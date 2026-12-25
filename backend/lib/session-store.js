const session = require('express-session');

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_TOUCH_THROTTLE_MS = 60 * 1000;

class SqliteSessionStore extends session.Store {
  constructor({ db, ttlMs = DEFAULT_TTL_MS, cleanupIntervalMs = DEFAULT_CLEANUP_INTERVAL_MS, touchThrottleMs = DEFAULT_TOUCH_THROTTLE_MS, now = Date.now, logger = null } = {}) {
    super();
    if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
      throw new TypeError('SQLite database handle is required');
    }
    this.db = db;
    this.ttlMs = ttlMs;
    this.touchThrottleMs = touchThrottleMs;
    this.now = now;
    this.logger = logger;
    this.cleanupErrorLogged = false;
    this.db.exec('CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expires_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);');
    this.getStmt = this.db.prepare('SELECT sess, expires_at FROM sessions WHERE sid = ?');
    this.setStmt = this.db.prepare('INSERT INTO sessions (sid, sess, expires_at) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires_at = excluded.expires_at');
    this.destroyStmt = this.db.prepare('DELETE FROM sessions WHERE sid = ?');
    this.destroyOthersStmt = this.db.prepare('DELETE FROM sessions WHERE sid != ?');
    this.clearAllStmt = this.db.prepare('DELETE FROM sessions');
    this.touchStmt = this.db.prepare('UPDATE sessions SET expires_at = ? WHERE sid = ? AND expires_at <= ?');
    this.pruneStmt = this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
    this.cleanupTimer = null;
    if (cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        try {
          this.clearExpired();
        } catch (error) {
          if (!this.cleanupErrorLogged && this.logger && typeof this.logger.warn === 'function') {
            this.cleanupErrorLogged = true;
            this.logger.warn('Failed to prune expired sessions:', error.message);
          }
          return undefined;
        }
        return undefined;
      }, cleanupIntervalMs);
      if (typeof this.cleanupTimer.unref === 'function') {
        this.cleanupTimer.unref();
      }
    }
  }

  _resolveExpiry(sess) {
    const rawExpires = sess?.cookie?.expires;
    if (rawExpires) {
      const parsed = rawExpires instanceof Date ? rawExpires.getTime() : Date.parse(rawExpires);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
    const maxAge = Number(sess?.cookie?.maxAge);
    if (Number.isFinite(maxAge) && maxAge > 0) {
      return this.now() + maxAge;
    }
    return this.now() + this.ttlMs;
  }

  get(sid, callback) {
    try {
      const row = this.getStmt.get(sid);
      if (!row) {
        return callback(null, null);
      }
      if (row.expires_at <= this.now()) {
        this.destroyStmt.run(sid);
        return callback(null, null);
      }
      try {
        return callback(null, JSON.parse(row.sess));
      } catch {
        this.destroyStmt.run(sid);
        return callback(null, null);
      }
    } catch (error) {
      return callback(error);
    }
  }

  set(sid, sess, callback) {
    try {
      this.setStmt.run(sid, JSON.stringify(sess), this._resolveExpiry(sess));
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }

  destroy(sid, callback) {
    try {
      this.destroyStmt.run(sid);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }

  touch(sid, sess, callback) {
    try {
      const nextExpiry = this._resolveExpiry(sess);
      this.touchStmt.run(nextExpiry, sid, nextExpiry - this.touchThrottleMs);
      if (callback) callback(null);
    } catch (error) {
      if (callback) callback(error);
    }
  }

  destroyOthers(keepSid) {
    return keepSid ? this.destroyOthersStmt.run(keepSid).changes : this.clearAll();
  }

  clearAll() {
    return this.clearAllStmt.run().changes;
  }

  clearExpired() {
    return this.pruneStmt.run(this.now()).changes;
  }

  close() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}

module.exports = { SqliteSessionStore };
