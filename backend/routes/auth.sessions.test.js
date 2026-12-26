const { once } = require('node:events');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { afterAll, beforeAll, beforeEach, describe, expect, jest: jestObject, test } = require('@jest/globals');

jestObject.mock('../db', () => {
  const Database = require('better-sqlite3');
  const testDb = new Database(':memory:');
  testDb.exec('CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_login INTEGER)');
  return testDb;
});

jestObject.mock('../lib/logger', () => ({
  Logger: jestObject.fn(() => ({
    debug: jestObject.fn(),
    info: jestObject.fn(),
    warn: jestObject.fn(),
    error: jestObject.fn(),
  })),
}));

const db = require('../db');
const authRoutes = require('./auth');
const recoveryManager = require('../lib/recovery-manager');
const { SqliteSessionStore } = require('../lib/session-store');
const { requireAuth } = require('../middleware/auth');

const originalEnableAuth = process.env.ENABLE_AUTH;
const originalRecoveryMode = process.env.RECOVERY_MODE;
let server;
let baseUrl;
let store;

async function call(method, route, { cookie, body } = {}) {
  const headers = { Connection: 'close' };
  if (cookie) headers.Cookie = cookie;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  return {
    status: res.status,
    cookie: setCookie ? setCookie.split(';')[0] : null,
    body: await res.json(),
  };
}

beforeAll(async () => {
  process.env.ENABLE_AUTH = 'true';
  store = new SqliteSessionStore({ db, cleanupIntervalMs: 0 });
  const app = express();
  app.use(express.json());
  app.use(session({
    secret: 'test-session-secret',
    store,
    resave: false,
    saveUninitialized: false,
    name: 'portracker.sid',
    cookie: { secure: false, httpOnly: true, maxAge: 24 * 60 * 60 * 1000, sameSite: 'lax' },
  }));
  app.use('/api/auth', authRoutes);
  app.get('/api/protected', requireAuth, (_req, res) => res.json({ ok: true }));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (originalEnableAuth === undefined) delete process.env.ENABLE_AUTH;
  else process.env.ENABLE_AUTH = originalEnableAuth;
  if (originalRecoveryMode === undefined) delete process.env.RECOVERY_MODE;
  else process.env.RECOVERY_MODE = originalRecoveryMode;
  store?.close();
  server?.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.close();
});

beforeEach(async () => {
  store.clearAll();
  db.exec('DELETE FROM users');
  const hash = await bcrypt.hash('OldPassword123!', 4);
  db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)').run('admin-1', 'admin', hash, Date.now());
});

describe('session invalidation on credential changes', () => {
  test('password change rotates caller cookie and invalidates other sessions', async () => {
    const sessionA = await call('POST', '/api/auth/login', { body: { username: 'admin', password: 'OldPassword123!' } });
    const sessionB = await call('POST', '/api/auth/login', { body: { username: 'admin', password: 'OldPassword123!' } });
    expect((await call('GET', '/api/protected', { cookie: sessionA.cookie })).status).toBe(200);
    expect((await call('GET', '/api/protected', { cookie: sessionB.cookie })).status).toBe(200);

    const changed = await call('POST', '/api/auth/change-password', {
      cookie: sessionA.cookie,
      body: { currentPassword: 'OldPassword123!', newPassword: 'NewPassword456!' },
    });
    expect(changed.status).toBe(200);
    expect(changed.cookie).toBeTruthy();
    expect(changed.cookie).not.toBe(sessionA.cookie);
    expect((await call('GET', '/api/protected', { cookie: changed.cookie })).status).toBe(200);
    expect((await call('GET', '/api/protected', { cookie: sessionA.cookie })).status).toBe(401);
    expect((await call('GET', '/api/protected', { cookie: sessionB.cookie })).status).toBe(401);
  });

  test('recovery key login invalidates other active sessions', async () => {
    const stolen = await call('POST', '/api/auth/login', { body: { username: 'admin', password: 'OldPassword123!' } });
    expect((await call('GET', '/api/protected', { cookie: stolen.cookie })).status).toBe(200);

    process.env.RECOVERY_MODE = 'true';
    const recoveryKey = recoveryManager.generateKey();
    const recovered = await call('POST', '/api/auth/login', { body: { username: 'admin', password: recoveryKey } });
    expect(recovered.status).toBe(200);
    expect(recovered.body.requirePasswordChange).toBe(true);
    expect((await call('GET', '/api/protected', { cookie: recovered.cookie })).status).toBe(200);
    expect((await call('GET', '/api/protected', { cookie: stolen.cookie })).status).toBe(401);
  });
});
