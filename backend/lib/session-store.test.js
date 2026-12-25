const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { describe, expect, test } = require('@jest/globals');
const { SqliteSessionStore } = require('./session-store');

function callAsync(fn) {
  return new Promise((resolve, reject) => {
    fn((err, value) => (err ? reject(err) : resolve(value)));
  });
}

describe('SqliteSessionStore', () => {
  test('supports set, get, touch, destroy, and expiry pruning', async () => {
    let clock = 1000000;
    const db = new Database(':memory:');
    const store = new SqliteSessionStore({ db, now: () => clock, cleanupIntervalMs: 0, touchThrottleMs: 0 });
    try {
      const sess = { userId: 'u1', cookie: { maxAge: 5000 } };
      await callAsync(cb => store.set('sid-1', sess, cb));
      expect(await callAsync(cb => store.get('sid-1', cb))).toEqual(sess);

      clock += 3000;
      await callAsync(cb => store.touch('sid-1', { cookie: { maxAge: 5000 } }, cb));
      clock += 3000;
      expect(await callAsync(cb => store.get('sid-1', cb))).toEqual(sess);

      clock += 6000;
      expect(await callAsync(cb => store.get('sid-1', cb))).toBeNull();

      await callAsync(cb => store.set('sid-2', { userId: 'u2', cookie: { maxAge: 1000 } }, cb));
      await callAsync(cb => store.set('sid-3', { userId: 'u3', cookie: { maxAge: 10000 } }, cb));
      clock += 2000;
      expect(store.clearExpired()).toBe(1);
      expect(await callAsync(cb => store.get('sid-3', cb))).toEqual({ userId: 'u3', cookie: { maxAge: 10000 } });

      await callAsync(cb => store.destroy('sid-3', cb));
      expect(await callAsync(cb => store.get('sid-3', cb))).toBeNull();
    } finally {
      store.close();
      db.close();
    }
  });

  test('removes malformed session payloads cleanly', async () => {
    const db = new Database(':memory:');
    const store = new SqliteSessionStore({ db, cleanupIntervalMs: 0 });
    try {
      db.prepare('INSERT INTO sessions (sid, sess, expires_at) VALUES (?, ?, ?)').run('corrupt', '{bad-json', Date.now() + 60000);
      expect(await callAsync(cb => store.get('corrupt', cb))).toBeNull();
      expect(db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE sid = ?').get('corrupt').count).toBe(0);
    } finally {
      store.close();
      db.close();
    }
  });

  test('persists sessions across store instances on the same SQLite file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-sess-'));
    const dbPath = path.join(dir, 'sessions.db');
    const nowMs = Date.now();
    const db1 = new Database(dbPath);
    const store1 = new SqliteSessionStore({ db: db1, now: () => nowMs, cleanupIntervalMs: 0 });
    let db2;
    let store2;
    try {
      const payload = { userId: 'admin', cookie: { expires: new Date(nowMs + 60000).toISOString() } };
      await callAsync(cb => store1.set('persist-sid', payload, cb));
      store1.close();
      db1.close();

      db2 = new Database(dbPath);
      store2 = new SqliteSessionStore({ db: db2, now: () => nowMs + 1000, cleanupIntervalMs: 0 });
      expect(await callAsync(cb => store2.get('persist-sid', cb))).toEqual(payload);
    } finally {
      store2?.close();
      db2?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('throttles touch writes and supports destroyOthers and clearAll', async () => {
    let clock = 1000000;
    const db = new Database(':memory:');
    const store = new SqliteSessionStore({ db, now: () => clock, cleanupIntervalMs: 0, touchThrottleMs: 60000 });
    try {
      await callAsync(cb => store.set('sid-a', { userId: 'u1', cookie: { maxAge: 120000 } }, cb));
      const initialExpiry = db.prepare('SELECT expires_at FROM sessions WHERE sid = ?').get('sid-a').expires_at;

      clock += 30000;
      await callAsync(cb => store.touch('sid-a', { cookie: { maxAge: 120000 } }, cb));
      expect(db.prepare('SELECT expires_at FROM sessions WHERE sid = ?').get('sid-a').expires_at).toBe(initialExpiry);

      clock += 30000;
      await callAsync(cb => store.touch('sid-a', { cookie: { maxAge: 120000 } }, cb));
      expect(db.prepare('SELECT expires_at FROM sessions WHERE sid = ?').get('sid-a').expires_at).toBe(clock + 120000);

      await callAsync(cb => store.set('sid-b', { userId: 'u1', cookie: { maxAge: 120000 } }, cb));
      await callAsync(cb => store.set('sid-c', { userId: 'u1', cookie: { maxAge: 120000 } }, cb));
      expect(store.destroyOthers('sid-b')).toBe(2);
      expect(db.prepare('SELECT sid FROM sessions').all().map(r => r.sid)).toEqual(['sid-b']);
      expect(store.clearAll()).toBe(1);
      expect(db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c).toBe(0);
    } finally {
      store.close();
      db.close();
    }
  });

  test('logs cleanup timer errors once through logger.warn', async () => {
    const warnings = [];
    const db = new Database(':memory:');
    const store = new SqliteSessionStore({
      db,
      cleanupIntervalMs: 15,
      logger: { warn: (...args) => warnings.push(args.join(' ')) },
    });
    store.pruneStmt = { run: () => { throw new Error('disk locked'); } };
    try {
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('disk locked');
    } finally {
      store.close();
      db.close();
    }
  });
});
