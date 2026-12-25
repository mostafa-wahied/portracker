const { describe, expect, test } = require('@jest/globals');
const express = require('express');
const { once } = require('node:events');
const { isApiKeyRequest, requireLocalApiKeyScope, requireLocalServerParam } = require('../middleware/auth');

async function withApp(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

describe('local API key scope middleware', () => {
  function buildApp(authInjector) {
    const app = express();
    app.use((req, _res, next) => {
      authInjector(req);
      next();
    });
    app.get('/api/all-ports', requireLocalApiKeyScope, (req, res) => {
      const rows = isApiKeyRequest(req)
        ? [{ id: 'local' }]
        : [{ id: 'local' }, { id: 'peer-c' }];
      res.json(rows);
    });
    app.get('/api/servers/:id/scan', requireLocalApiKeyScope, requireLocalServerParam, (req, res) => {
      res.json({ serverId: req.params.id });
    });
    app.post('/api/servers/:id/generate-port', requireLocalApiKeyScope, requireLocalServerParam, (req, res) => {
      res.json({ serverId: req.params.id });
    });
    app.get('/api/containers/:id/details', requireLocalApiKeyScope, (req, res) => {
      res.json({ containerId: req.params.id, serverId: req.query.server_id || 'local' });
    });
    app.get('/api/ping', requireLocalApiKeyScope, (req, res) => {
      res.json({ ok: true, serverId: req.query.server_id || 'local' });
    });
    return app;
  }

  test('restricts local API key requests to local server and allows container IDs', async () => {
    const app = buildApp(req => { req.apiKeyServerId = 'local'; });
    await withApp(app, async baseUrl => {
      const allPorts = await fetch(`${baseUrl}/api/all-ports`, { headers: { Connection: 'close' } });
      expect(allPorts.status).toBe(200);
      expect(await allPorts.json()).toEqual([{ id: 'local' }]);

      const localScan = await fetch(`${baseUrl}/api/servers/local/scan`, { headers: { Connection: 'close' } });
      expect(localScan.status).toBe(200);

      const containerDetails = await fetch(`${baseUrl}/api/containers/abc123def456/details`, { headers: { Connection: 'close' } });
      expect(containerDetails.status).toBe(200);
      expect((await containerDetails.json()).containerId).toBe('abc123def456');

      const localPing = await fetch(`${baseUrl}/api/ping?host_ip=127.0.0.1&host_port=4999`, { headers: { Connection: 'close' } });
      expect(localPing.status).toBe(200);

      const denied = [
        ['GET', '/api/servers/peer-c/scan'],
        ['POST', '/api/servers/peer-c/generate-port'],
        ['GET', '/api/containers/abc123def456/details?server_id=peer-c'],
        ['GET', '/api/ping?server_id=peer-c&host_ip=127.0.0.1&host_port=4999'],
        ['GET', '/api/ping?target_server_url=http://127.0.0.1:4999&host_ip=127.0.0.1&host_port=4999'],
        ['GET', '/api/ping?server_id=local&server_id=peer-c&host_ip=127.0.0.1&host_port=4999'],
        ['GET', '/api/ping?server_id=%20&host_ip=127.0.0.1&host_port=4999'],
        ['GET', '/api/ping?server_id=%EF%BB%BF&host_ip=127.0.0.1&host_port=4999'],
        ['GET', '/api/ping?target_server_url=%20&host_ip=127.0.0.1&host_port=4999'],
      ];
      for (const [method, route] of denied) {
        const res = await fetch(`${baseUrl}${route}`, { method, headers: { Connection: 'close' } });
        expect(res.status).toBe(403);
      }
    });
  });

  test('rejects non-local API key identity even when targeting local routes', async () => {
    const app = buildApp(req => { req.apiKeyServerId = 'peer-b'; });
    await withApp(app, async baseUrl => {
      const scan = await fetch(`${baseUrl}/api/servers/local/scan`, { headers: { Connection: 'close' } });
      expect(scan.status).toBe(403);
      const ping = await fetch(`${baseUrl}/api/ping?host_ip=127.0.0.1&host_port=4999`, { headers: { Connection: 'close' } });
      expect(ping.status).toBe(403);
      const allPorts = await fetch(`${baseUrl}/api/all-ports`, { headers: { Connection: 'close' } });
      expect(allPorts.status).toBe(403);
    });
  });

  test('preserves peer access for authenticated user sessions', async () => {
    const app = buildApp(req => {
      req.session = { userId: 'admin-1' };
    });
    await withApp(app, async baseUrl => {
      const allPorts = await fetch(`${baseUrl}/api/all-ports`, { headers: { Connection: 'close' } });
      expect(await allPorts.json()).toEqual([{ id: 'local' }, { id: 'peer-c' }]);
      const scan = await fetch(`${baseUrl}/api/servers/peer-c/scan`, { headers: { Connection: 'close' } });
      expect(scan.status).toBe(200);
      const ping = await fetch(`${baseUrl}/api/ping?server_id=peer-c&target_server_url=http://127.0.0.1:4999&host_ip=127.0.0.1&host_port=4999`, { headers: { Connection: 'close' } });
      expect(ping.status).toBe(200);
    });
  });
});
