const crypto = require('node:crypto');
const { isAuthEnabled } = require('../middleware/auth');

const MAX_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;
const MIN_SETUP_TOKEN_LENGTH = 8;
const MAX_RATE_BUCKETS = 1000;

let activeToken = null;
let tokenSource = null;
let loggedNotice = false;
const attempts = new Map();

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function getUserCount(db) {
  try {
    const row = db.prepare('SELECT COUNT(*) as count FROM users').get();
    return Number(row?.count || 0);
  } catch {
    return 0;
  }
}

function invalidateSetupToken() {
  activeToken = null;
  tokenSource = null;
  loggedNotice = false;
}

function initializeSetupToken({ db, logger, env = process.env } = {}) {
  const authEnabled = env === process.env ? isAuthEnabled() : env.ENABLE_AUTH === 'true';
  if (!authEnabled || getUserCount(db) > 0) {
    invalidateSetupToken();
    return null;
  }

  if (env.SETUP_TOKEN !== undefined && env.SETUP_TOKEN !== '') {
    const configured = String(env.SETUP_TOKEN).trim();
    if (configured.length < MIN_SETUP_TOKEN_LENGTH) {
      invalidateSetupToken();
      throw new Error(`SETUP_TOKEN must be at least ${MIN_SETUP_TOKEN_LENGTH} characters when set`);
    }
    const changed = activeToken !== configured || tokenSource !== 'env';
    activeToken = configured;
    tokenSource = 'env';
    if (changed || !loggedNotice) {
      loggedNotice = true;
      logger?.info('First-time admin setup requires configured SETUP_TOKEN');
    }
    return { source: 'env' };
  }

  if (!activeToken || tokenSource !== 'generated') {
    activeToken = crypto.randomBytes(16).toString('hex');
    tokenSource = 'generated';
    loggedNotice = false;
  }

  if (!loggedNotice) {
    loggedNotice = true;
    logger?.warn('');
    if (env.SETUP_TOKEN === '') {
      logger?.warn('SETUP_TOKEN is set but empty; generated a one-time setup token instead.');
    }
    logger?.warn('First-time admin setup requires this one-time token:');
    logger?.warn(`  ${activeToken}`);
    logger?.warn('Enter this token in the setup screen, or set SETUP_TOKEN (min 8 chars) before first start.');
    logger?.warn('');
  }

  return { source: 'generated' };
}

function validateSetupToken(candidate) {
  if (typeof candidate !== 'string' || !activeToken) {
    return false;
  }
  const trimmed = candidate.trim();
  if (!trimmed) {
    return false;
  }
  return crypto.timingSafeEqual(sha256(trimmed), sha256(activeToken));
}

function shouldRateLimitSetup() {
  return tokenSource === 'env';
}

function pruneExpiredAttempts(now) {
  for (const [entryKey, list] of attempts.entries()) {
    const fresh = list.filter(ts => now - ts < WINDOW_MS);
    if (fresh.length === 0) {
      attempts.delete(entryKey);
    } else if (fresh.length !== list.length) {
      attempts.set(entryKey, fresh);
    }
  }
}

function makeRoomForAttempt(bucketKey) {
  if (attempts.size < MAX_RATE_BUCKETS || attempts.has(bucketKey)) {
    return true;
  }
  for (const [entryKey, list] of attempts.entries()) {
    if (list.length < MAX_ATTEMPTS) {
      attempts.delete(entryKey);
      if (attempts.size < MAX_RATE_BUCKETS) {
        return true;
      }
    }
  }
  return attempts.size < MAX_RATE_BUCKETS;
}

function isSetupRateLimited(key, now = Date.now()) {
  const bucketKey = String(key || 'unknown');
  const recent = (attempts.get(bucketKey) || []).filter(ts => now - ts < WINDOW_MS);
  if (recent.length === 0) {
    attempts.delete(bucketKey);
    return { allowed: true, retryAfter: 0 };
  }
  attempts.set(bucketKey, recent);
  if (recent.length >= MAX_ATTEMPTS) {
    const retryAfter = Math.max(1, Math.ceil((WINDOW_MS - (now - recent[0])) / 1000));
    return { allowed: false, retryAfter };
  }
  return { allowed: true, retryAfter: 0 };
}

function recordFailedSetupAttempt(key, now = Date.now()) {
  const bucketKey = String(key || 'unknown');
  pruneExpiredAttempts(now);
  if (!makeRoomForAttempt(bucketKey)) {
    return;
  }
  const recent = (attempts.get(bucketKey) || []).filter(ts => now - ts < WINDOW_MS);
  recent.push(now);
  attempts.set(bucketKey, recent);
}

function resetSetupState() {
  invalidateSetupToken();
  attempts.clear();
}

module.exports = {
  initializeSetupToken,
  ensureSetupToken: initializeSetupToken,
  validateSetupToken,
  invalidateSetupToken,
  shouldRateLimitSetup,
  isSetupRateLimited,
  recordFailedSetupAttempt,
  resetSetupState,
};
