import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRequestUrl, apiFetch } from './api-fetch.js';
import { createHealthPoller } from './service-health-state.js';

test('strips embedded credentials from relative API URLs against credentialed page URL', () => {
  assert.equal(
    resolveRequestUrl('/api/servers', 'http://alice:secret@nas.local:4999/dashboard?tab=1'),
    'http://nas.local:4999/api/servers'
  );
  assert.equal(
    resolveRequestUrl('/api/all-ports?debug=true', 'https://alice:secret@proxy.example/app/'),
    'https://proxy.example/api/all-ports?debug=true'
  );
  assert.equal(
    resolveRequestUrl('api/version', 'http://alice:secret@nas.local:4999/sub/'),
    'http://nas.local:4999/sub/api/version'
  );
});

test('strips embedded credentials from absolute http(s) URLs while keeping clean URLs unchanged', () => {
  assert.equal(
    resolveRequestUrl('http://bob:pass@peer.local:4999/api/notes', 'http://nas.local:4999/'),
    'http://peer.local:4999/api/notes'
  );
  assert.equal(
    resolveRequestUrl('https://peer.local:4999/api/health', 'http://alice:secret@nas.local:4999/'),
    'https://peer.local:4999/api/health'
  );
  assert.equal(
    resolveRequestUrl('/api/version', 'http://nas.local:4999/'),
    'http://nas.local:4999/api/version'
  );
});

test('apiFetch delegates resolved URL and init options to global fetch', async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  let seen = null;
  globalThis.window = { location: { href: 'http://alice:secret@nas.local:4999/' } };
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    return { ok: true };
  };
  try {
    await apiFetch('/api/auth/status', { credentials: 'include' });
    assert.deepEqual(seen, {
      url: 'http://nas.local:4999/api/auth/status',
      init: { credentials: 'include' },
    });
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});

test('createHealthPoller defaults to apiFetch and strips embedded credentials', async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  let seenUrl = null;
  globalThis.window = { location: { href: 'http://alice:secret@nas.local:4999/' } };
  globalThis.fetch = async (url) => {
    seenUrl = url;
    return { ok: true, status: 200, json: async () => ({ services: [] }) };
  };
  const poller = createHealthPoller({ refreshMs: 60000, onState: () => {} });
  try {
    await poller.start();
    assert.equal(seenUrl, 'http://nas.local:4999/api/services');
  } finally {
    poller.stop();
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});
