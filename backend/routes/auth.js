/**
 * Authentication Routes
 * 
 * Handles user authentication including login, logout, and initial setup.
 * All endpoints use session-based authentication with bcrypt password hashing.
 */

const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('../db');
const { Logger } = require('../lib/logger');
const { isAuthEnabled, requireAuth } = require('../middleware/auth');
const recoveryManager = require('../lib/recovery-manager');
const {
  ensureSetupToken,
  validateSetupToken,
  invalidateSetupToken,
  shouldRateLimitSetup,
  isSetupRateLimited,
  recordFailedSetupAttempt,
} = require('../lib/setup-token');

const router = express.Router();
const logger = new Logger('AuthRoutes', { debug: process.env.DEBUG === 'true' });

router.get('/status', (req, res) => {
  try {
    if (!isAuthEnabled()) {
      return res.json({
        authEnabled: false,
        authenticated: true,
        setupRequired: false
      });
    }

    let userCount;
    try {
      userCount = db.prepare('SELECT COUNT(*) as count FROM users').get();
    } catch (err) {
      logger.warn('Users table does not exist yet, setup required:', err.message);
      return res.json({
        authEnabled: true,
        authenticated: false,
        setupRequired: true
      });
    }

    const setupRequired = userCount.count === 0;
    const authenticated = !!(req.session && req.session.userId);
    if (setupRequired) {
      ensureSetupToken({ db, logger });
    }

    res.json({
      authEnabled: true,
      authenticated,
      setupRequired,
      setupTokenRequired: setupRequired,
      username: authenticated ? req.session.username : null
    });
  } catch (error) {
    logger.error('Error checking auth status:', error.message);
    res.status(500).json({ error: 'Failed to check authentication status' });
  }
});

router.post('/setup', async (req, res) => {
  try {
    if (!isAuthEnabled()) {
      return res.status(400).json({ error: 'Authentication is not enabled' });
    }

    const clientIp = req.ip || req.socket?.remoteAddress;
    if (shouldRateLimitSetup()) {
      const limitResult = isSetupRateLimited(clientIp);
      if (!limitResult.allowed) {
        res.set('Retry-After', String(limitResult.retryAfter));
        return res.status(429).json({
          error: `Too many setup attempts; retry in ${limitResult.retryAfter} seconds`,
          retryAfter: limitResult.retryAfter,
        });
      }
    }

    const { username, password, setupToken } = req.body || {};

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const trimmedUsername = typeof username === 'string' ? username.trim() : '';
    if (trimmedUsername.length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters' });
    }

    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    let userCount;
    try {
      userCount = db.prepare('SELECT COUNT(*) as count FROM users').get();
    } catch (dbError) {
      logger.error('Users table does not exist:', dbError.message);
      return res.status(500).json({ error: 'Database not initialized' });
    }

    if (userCount.count > 0) {
      return res.status(400).json({ error: 'Setup already completed' });
    }

    try {
      ensureSetupToken({ db, logger });
    } catch (tokenError) {
      logger.error('Invalid setup token configuration:', tokenError.message);
      return res.status(500).json({ error: 'Setup configuration error' });
    }

    if (!validateSetupToken(setupToken)) {
      if (shouldRateLimitSetup()) {
        recordFailedSetupAttempt(clientIp);
      }
      return res.status(403).json({ error: 'Invalid or missing setup token' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const userId = crypto.randomUUID();
    const now = Date.now();

    const createAdmin = db.transaction(() => {
      const current = db.prepare('SELECT COUNT(*) as count FROM users').get();
      if (current.count > 0) {
        return { status: 400, error: 'Setup already completed' };
      }
      if (!validateSetupToken(setupToken)) {
        return { status: 403, error: 'Invalid or missing setup token' };
      }
      db.prepare(
        'INSERT INTO users (id, username, password_hash, created_at, last_login) VALUES (?, ?, ?, ?, ?)'
      ).run(userId, trimmedUsername, passwordHash, now, now);
      return { ok: true };
    });

    const result = createAdmin.immediate();
    if (!result.ok) {
      if (result.status === 403 && shouldRateLimitSetup()) {
        recordFailedSetupAttempt(clientIp);
      }
      return res.status(result.status).json({ error: result.error });
    }

    invalidateSetupToken();

    req.session.regenerate((err) => {
      if (err) {
        logger.error('Session regeneration failed:', err.message);
        return res.status(500).json({ error: 'Setup failed' });
      }

      req.session.userId = userId;
      req.session.username = trimmedUsername;

      req.session.save((saveErr) => {
        if (saveErr) {
          logger.error('Session save failed:', saveErr.message);
          return res.status(500).json({ error: 'Setup failed' });
        }

        logger.info(`Initial admin user created: ${trimmedUsername}`);

        res.json({
          success: true,
          message: 'Setup completed successfully',
          username: trimmedUsername
        });
      });
    });
  } catch (error) {
    logger.error('Error during setup:', error.message);
    res.status(500).json({ error: 'Setup failed' });
  }
});

router.post('/login', async (req, res) => {
  try {
    if (!isAuthEnabled()) {
      return res.status(400).json({ error: 'Authentication is not enabled' });
    }

    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const trimmedUsername = typeof username === 'string' ? username.trim() : username;

    const isRecoveryKey = recoveryManager.validateKey(password);
    
    if (isRecoveryKey) {
      let user;
      try {
        user = db.prepare('SELECT * FROM users LIMIT 1').get();
      } catch (dbError) {
        logger.error('Database error during recovery:', dbError.message);
        return res.status(500).json({ error: 'Recovery failed' });
      }

      if (!user) {
        return res.status(400).json({ error: 'No users found in database' });
      }

      recoveryManager.markAsUsed();

      req.session.regenerate((err) => {
        if (err) {
          logger.error('Session regeneration failed:', err.message);
          return res.status(500).json({ error: 'Recovery failed' });
        }

        req.session.userId = user.id;
        req.session.username = user.username;
        req.session.requirePasswordChange = true;

        req.session.save((saveErr) => {
          if (saveErr) {
            logger.error('Session save failed:', saveErr.message);
            return res.status(500).json({ error: 'Recovery failed' });
          }

          if (typeof req.sessionStore?.destroyOthers === 'function') {
            req.sessionStore.destroyOthers(req.sessionID);
          }

          logger.info(`Recovery key used for user: ${user.username}`);

          return res.json({
            success: true,
            username: user.username,
            requirePasswordChange: true
          });
        });
      });
      return;
    }

    let user;
    try {
      user = db.prepare('SELECT * FROM users WHERE username = ?').get(trimmedUsername);
    } catch (dbError) {
      logger.error('Database error during login:', dbError.message);
      return res.status(500).json({ error: 'Login failed' });
    }

    const hashToCompare = user ? user.password_hash : '$2a$10$AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const isValid = await bcrypt.compare(password, hashToCompare);

    if (!user || !isValid) {
      logger.debug(`Failed login attempt for user: ${trimmedUsername}`);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(Date.now(), user.id);

    req.session.regenerate((err) => {
      if (err) {
        logger.error('Session regeneration failed:', err.message);
        return res.status(500).json({ error: 'Login failed' });
      }

      req.session.userId = user.id;
      req.session.username = user.username;

      req.session.save((saveErr) => {
        if (saveErr) {
          logger.error('Session save failed:', saveErr.message);
          return res.status(500).json({ error: 'Login failed' });
        }

        logger.info(`User logged in: ${user.username}`);

        res.json({
          success: true,
          username: user.username
        });
      });
    });
  } catch (error) {
    logger.error('Error during login:', error.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

router.post('/logout', (req, res) => {
  const username = req.session?.username;
  
  req.session.destroy((err) => {
    if (err) {
      logger.error('Error destroying session:', err.message);
      return res.status(500).json({ error: 'Logout failed' });
    }

    if (username) {
      logger.info(`User logged out: ${username}`);
    }

    res.json({ success: true, message: 'Logged out successfully' });
  });
});

router.post('/change-password', requireAuth, async (req, res) => {
  try {
    if (!isAuthEnabled()) {
      return res.status(400).json({ error: 'Authentication is not enabled' });
    }

    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const { currentPassword, newPassword } = req.body;

    if (!newPassword) {
      return res.status(400).json({ error: 'New password is required' });
    }

    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    const requirePasswordChange = req.session.requirePasswordChange;

    if (!requirePasswordChange && !currentPassword) {
      return res.status(400).json({ error: 'Current password is required' });
    }

    let user;
    try {
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    } catch (dbError) {
      logger.error('Database error during password change:', dbError.message);
      return res.status(500).json({ error: 'Password change failed' });
    }

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (!requirePasswordChange) {
      const isValidCurrent = await bcrypt.compare(currentPassword, user.password_hash);
      if (!isValidCurrent) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);

    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, user.id);

    req.session.regenerate((regenErr) => {
      if (regenErr) {
        logger.error('Session regeneration failed:', regenErr.message);
        return res.status(500).json({ error: 'Password change failed' });
      }

      req.session.userId = user.id;
      req.session.username = user.username;

      req.session.save((saveErr) => {
        if (saveErr) {
          logger.error('Session save failed:', saveErr.message);
          return res.status(500).json({ error: 'Password change failed' });
        }

        if (typeof req.sessionStore?.destroyOthers === 'function') {
          req.sessionStore.destroyOthers(req.sessionID);
        }

        logger.info(`Password changed for user: ${user.username}`);

        res.json({
          success: true,
          message: 'Password changed successfully'
        });
      });
    });
  } catch (error) {
    logger.error('Error during password change:', error.message);
    res.status(500).json({ error: 'Password change failed' });
  }
});

module.exports = router;
