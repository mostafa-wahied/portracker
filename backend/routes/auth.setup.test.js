const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Database = require('better-sqlite3');
const express = require('express');
const session = require('express-session');
const {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest: jestObject,
  test,
} = require('@jest/globals');

const warnMessages = [];
const infoMessages = [];

jestObject.mock('../db', () => {
  const MockDatabase = require('better-sqlite3');
  const testDb = new MockDatabase(':memory:');
  testDb.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_login INTEGER
    )
  `);
  return testDb;
});

jestObject.mock('../lib/logger', () => ({
  Logger: jestObject.fn(() => ({
    debug: jestObject.fn(),
    info: jestObject.fn((...args) => infoMessages.push(args.join(' '))),
    warn: jestObject.fn((...args) => warnMessages.push(args.join(' '))),
    error: jestObject.fn(),
  })),
}));

const db = require('../db');
const authRoutes = require('./auth');
const {
  initializeSetupToken,
  isSetupRateLimited,
  recordFailedSetupAttempt,
  resetSetupState,
} = require('../lib/setup-token');

const originalEnableAuth = process.env.ENABLE_AUTH;
const originalSetupToken = process.env.SETUP_TOKEN;
let server;
let baseUrl;

async function postJson(pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  return { status: response.status, headers: response.headers, body: payload };
}

async function getJson(pathname) {
  const response = await fetch(`${baseUrl}${pathname}`);
  const payload = await response.json();
  return { status: response.status, body: payload };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(session({
    secret: 'test-session-secret',
    resave: false,
    saveUninitialized: false,
  }));
  app.use('/api/auth', authRoutes);
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) {
    await new Promise(resolve => server.close(resolve));
  }
  db.close();
});

beforeEach(() => {
  db.exec('DELETE FROM users');
  warnMessages.length = 0;
  infoMessages.length = 0;
  resetSetupState();
  process.env.ENABLE_AUTH = 'true';
  delete process.env.SETUP_TOKEN;
});

afterEach(() => {
  resetSetupState();
  if (originalEnableAuth === undefined) delete process.env.ENABLE_AUTH;
  else process.env.ENABLE_AUTH = originalEnableAuth;
  if (originalSetupToken === undefined) delete process.env.SETUP_TOKEN;
  else process.env.SETUP_TOKEN = originalSetupToken;
});

describe('first-run setup token enforcement', () => {
  test('rejects missing or invalid setupToken and allows valid SETUP_TOKEN once', async () => {
    process.env.SETUP_TOKEN = 'valid-setup-secret-1234';
    const statusBefore = await getJson('/api/auth/status');
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body.setupRequired).toBe(true);
    expect(statusBefore.body.setupTokenRequired).toBe(true);
    expect(JSON.stringify(statusBefore.body)).not.toContain('valid-setup-secret-1234');
    expect(infoMessages.join('\n')).not.toContain('valid-setup-secret-1234');

    const missing = await postJson('/api/auth/setup', { username: 'admin', password: 'password123' });
    expect(missing.status).toBe(403);
    const wrong = await postJson('/api/auth/setup', { username: 'admin', password: 'password123', setupToken: 'wrong-token' });
    expect(wrong.status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) as count FROM users').get().count).toBe(0);

    const ok = await postJson('/api/auth/setup', { username: 'admin', password: 'password123', setupToken: 'valid-setup-secret-1234' });
    expect(ok.status).toBe(200);
    expect(ok.body.success).toBe(true);
    expect(db.prepare('SELECT COUNT(*) as count FROM users').get().count).toBe(1);

    const second = await postJson('/api/auth/setup', { username: 'second', password: 'password123', setupToken: 'valid-setup-secret-1234' });
    expect(second.status).toBe(400);
  });

  test('generates and logs a one-time token when SETUP_TOKEN is unset or empty', async () => {
    process.env.SETUP_TOKEN = '';
    const status = await getJson('/api/auth/status');
    expect(status.status).toBe(200);
    expect(status.body.setupRequired).toBe(true);
    const tokenLine = warnMessages.find(line => /^[0-9a-f]{32}$/.test(line.trim()));
    expect(tokenLine).toBeDefined();
    const generatedToken = tokenLine.trim();
    expect(JSON.stringify(status.body)).not.toContain(generatedToken);

    const ok = await postJson('/api/auth/setup', { username: 'firstadmin', password: 'password123', setupToken: generatedToken });
    expect(ok.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) as count FROM users').get().count).toBe(1);

    const replay = await postJson('/api/auth/setup', { username: 'other', password: 'password123', setupToken: generatedToken });
    expect(replay.status).toBe(400);
  });

  test('fails closed when SETUP_TOKEN is whitespace or shorter than 8 characters', async () => {
    for (const badToken of ['short', '   ']) {
      process.env.SETUP_TOKEN = badToken;
      expect(() => initializeSetupToken({ db })).toThrow(/SETUP_TOKEN/);
      const status = await getJson('/api/auth/status');
      expect(status.status).toBe(500);
      const attempt = await postJson('/api/auth/setup', { username: 'admin', password: 'password123', setupToken: badToken });
      expect(attempt.status).toBe(500);
    }
    expect(db.prepare('SELECT COUNT(*) as count FROM users').get().count).toBe(0);
  });

  test('keeps setup token active if database transaction commit fails', async () => {
    process.env.SETUP_TOKEN = 'rollback-setup-token-1234';
    const originalPrepare = db.prepare.bind(db);
    const spy = jestObject.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (String(sql).includes('INSERT INTO users')) {
        return {
          run: () => {
            throw new Error('simulated disk error');
          },
        };
      }
      return originalPrepare(sql);
    });
    const failed = await postJson('/api/auth/setup', {
      username: 'admin',
      password: 'password123',
      setupToken: 'rollback-setup-token-1234',
    });
    expect(failed.status).toBe(500);
    spy.mockRestore();

    const recovered = await postJson('/api/auth/setup', {
      username: 'admin',
      password: 'password123',
      setupToken: 'rollback-setup-token-1234',
    });
    expect(recovered.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) as count FROM users').get().count).toBe(1);
  });
});

describe('first-run setup concurrency and rate limits', () => {
  test('allows only one admin user across concurrent setup requests', async () => {
    process.env.SETUP_TOKEN = 'concurrent-setup-token';
    const requests = Array.from({ length: 5 }, (_, idx) =>
      postJson('/api/auth/setup', {
        username: `admin-${idx}`,
        password: 'password123',
        setupToken: 'concurrent-setup-token',
      })
    );
    const results = await Promise.all(requests);
    expect(results.filter(item => item.status === 200)).toHaveLength(1);
    expect(results.filter(item => item.status === 400 || item.status === 403)).toHaveLength(4);
    expect(db.prepare('SELECT COUNT(*) as count FROM users').get().count).toBe(1);
  });

  test('enforces cross-connection IMMEDIATE lock on a file-backed SQLite database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portracker-tx-'));
    const filePath = path.join(dir, 'setup.db');
    const first = new Database(filePath);
    const second = new Database(filePath);
    try {
      first.exec('CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_login INTEGER)');
      first.exec('BEGIN IMMEDIATE');
      const blocked = second.transaction(() => {
        second.prepare('SELECT COUNT(*) as count FROM users').get();
      });
      expect(() => blocked.immediate()).toThrow(/locked|busy/i);
      first.exec('ROLLBACK');
    } finally {
      first.close();
      second.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rate limits wrong SETUP_TOKEN attempts with 429 without counting 400 typos or generated tokens', async () => {
    const status = await getJson('/api/auth/status');
    expect(status.status).toBe(200);
    const generated = warnMessages.find(line => /^[0-9a-f]{32}$/.test(line.trim())).trim();
    for (let idx = 0; idx < 12; idx += 1) {
      const rejected = await postJson('/api/auth/setup', { username: 'admin', password: 'password123', setupToken: 'wrong-token' });
      expect(rejected.status).toBe(403);
    }
    const stillWorks = await postJson('/api/auth/setup', { username: 'admin', password: 'password123', setupToken: generated });
    expect(stillWorks.status).toBe(200);

    db.exec('DELETE FROM users');
    resetSetupState();
    process.env.SETUP_TOKEN = 'rate-limit-setup-token';
    for (let idx = 0; idx < 12; idx += 1) {
      const validationErr = await postJson('/api/auth/setup', { username: 'ab', password: 'short', setupToken: 'wrong' });
      expect(validationErr.status).toBe(400);
    }
    for (let idx = 0; idx < 10; idx += 1) {
      const attempt = await postJson('/api/auth/setup', { username: 'admin', password: 'password123', setupToken: 'wrong-token' });
      expect(attempt.status).toBe(403);
    }
    const blocked = await postJson('/api/auth/setup', { username: 'admin', password: 'password123', setupToken: 'rate-limit-setup-token' });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(blocked.body.retryAfter).toBeGreaterThan(0);
    expect(db.prepare('SELECT COUNT(*) as count FROM users').get().count).toBe(0);
  });

  test('never evicts blocked rate-limit buckets when table reaches capacity', () => {
    const now = Date.now();
    for (let i = 0; i < 10; i += 1) {
      recordFailedSetupAttempt('10.0.0.1', now);
    }
    expect(isSetupRateLimited('10.0.0.1', now).allowed).toBe(false);
    for (let idx = 0; idx < 1050; idx += 1) {
      recordFailedSetupAttempt(`192.0.2.${idx}`, now);
    }
    expect(isSetupRateLimited('10.0.0.1', now).allowed).toBe(false);
  });
});
