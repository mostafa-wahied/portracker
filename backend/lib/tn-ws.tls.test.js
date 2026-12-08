const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const https = require("node:https");
const { once } = require("node:events");
const { execFileSync } = require("node:child_process");
const {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest: jestObject,
  test,
} = require("@jest/globals");

const warnMessages = [];

jestObject.mock("./logger", () => ({
  Logger: jestObject.fn(() => ({
    debug: jestObject.fn(),
    info: jestObject.fn(),
    warn: jestObject.fn((...args) => warnMessages.push(args.join(" "))),
    error: jestObject.fn(),
  })),
}));

jestObject.mock("./truenas-auto-discover", () => {
  const { jest: mockApi } = require("@jest/globals");
  return { discoverUIConfig: mockApi.fn(), generateWebSocketURLs: mockApi.fn() };
});

const WebSocket = require("ws");
const { discoverUIConfig, generateWebSocketURLs } = require("./truenas-auto-discover");
const { connectWs } = require("./tn-ws");

function createSelfSignedCert(dir, prefix = "cert", cn = "localhost", san = "DNS:localhost") {
  const keyFile = path.join(dir, `${prefix}-key.pem`);
  const certFile = path.join(dir, `${prefix}.pem`);
  const args = [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyFile, "-out", certFile,
    "-subj", `/CN=${cn}`, "-days", "1",
  ];
  if (san) args.push("-addext", `subjectAltName=${san}`);
  execFileSync("openssl", args, { stdio: "ignore", timeout: 10000 });
  const cert = fs.readFileSync(certFile);
  return {
    key: fs.readFileSync(keyFile),
    cert,
    certFile,
    fingerprint: new crypto.X509Certificate(cert).fingerprint256,
  };
}

async function startTlsServer(dir, prefix = "cert", cn = "localhost", san = "DNS:localhost") {
  const bundle = createSelfSignedCert(dir, prefix, cn, san);
  const logins = [];
  const frames = [];
  const server = https.createServer({ key: bundle.key, cert: bundle.cert });
  const wss = new WebSocket.Server({ server });
  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data);
      frames.push(message);
      if (message.msg === "connect") {
        socket.send(JSON.stringify({ msg: "connected" }));
      } else if (message.method === "auth.login_with_api_key") {
        logins.push(message.params[0]);
        socket.send(JSON.stringify({ msg: "result", id: message.id, result: true }));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    ...bundle,
    port: server.address().port,
    logins,
    frames,
    close: async () => {
      wss.clients.forEach((s) => s.terminate());
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function withTlsFixture(run, host = "127.0.0.1") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portracker-tls-"));
  const primary = await startTlsServer(dir);
  try {
    const url = `wss://${host}:${primary.port}/websocket`;
    generateWebSocketURLs.mockReturnValue([url]);
    await run({ ...primary, dir, url });
  } finally {
    await primary.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("TrueNAS TLS fingerprint pinning", () => {
  beforeEach(() => {
    warnMessages.length = 0;
    discoverUIConfig.mockResolvedValue(null);
  });

  afterEach(() => {
    delete process.env.TRUENAS_CERT_SHA256;
    delete process.env.TRUENAS_CA_FILE;
    jestObject.clearAllMocks();
  });

  test("authenticates with matching TRUENAS_CERT_SHA256 including pasted openssl prefix", async () => {
    await withTlsFixture(async ({ fingerprint, logins }) => {
      process.env.TRUENAS_CERT_SHA256 = `sha256 Fingerprint=${fingerprint.toLowerCase()}`;
      const session = await connectWs({ apiKey: "test-only", timeoutMs: 1500 });
      session.closeFn();
      expect(logins).toHaveLength(1);
    });
  });

  test("rejects mismatched TRUENAS_CERT_SHA256 before sending connect frame or API key", async () => {
    await withTlsFixture(async ({ logins, frames }) => {
      process.env.TRUENAS_CERT_SHA256 = "AB".repeat(32);
      await expect(connectWs({ apiKey: "test-only", timeoutMs: 1500 })).rejects.toThrow(/TRUENAS_CERT_SHA256/);
      expect(logins).toHaveLength(0);
      expect(frames).toHaveLength(0);
    });
  });

  test("falls back to right endpoint when first endpoint presents wrong certificate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portracker-tls-multi-"));
    const wrong = await startTlsServer(dir, "wrong");
    const right = await startTlsServer(dir, "right");
    try {
      generateWebSocketURLs.mockReturnValue([
        `wss://127.0.0.1:${wrong.port}/websocket`,
        `wss://127.0.0.1:${right.port}/websocket`,
      ]);
      process.env.TRUENAS_CERT_SHA256 = right.fingerprint;
      const session = await connectWs({ apiKey: "test-only", timeoutMs: 2500 });
      session.closeFn();
      expect(wrong.logins).toHaveLength(0);
      expect(wrong.frames).toHaveLength(0);
      expect(right.logins).toHaveLength(1);
    } finally {
      await wrong.close();
      await right.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("logs observed SHA-256 fingerprint once in unverified mode", async () => {
    await withTlsFixture(async ({ fingerprint, logins }) => {
      const normalized = fingerprint.replace(/[^0-9a-f]/gi, "").toUpperCase();
      const first = await connectWs({ apiKey: "test-only", timeoutMs: 1500 });
      first.closeFn();
      const second = await connectWs({ apiKey: "test-only", timeoutMs: 1500 });
      second.closeFn();
      expect(logins).toHaveLength(2);
      const unverifiedWarnings = warnMessages.filter((msg) => msg.includes("TrueNAS TLS certificate is not verified"));
      expect(unverifiedWarnings).toHaveLength(1);
      expect(unverifiedWarnings[0]).toContain(normalized);
    });
  });

  test("treats empty string TLS env vars as unset and warns once", async () => {
    await withTlsFixture(async ({ logins }) => {
      process.env.TRUENAS_CERT_SHA256 = "";
      process.env.TRUENAS_CA_FILE = "";
      const session = await connectWs({ apiKey: "test-only", timeoutMs: 1500 });
      session.closeFn();
      expect(logins).toHaveLength(1);
      expect(warnMessages.some((msg) => msg.includes("Empty TRUENAS_CERT_SHA256 or TRUENAS_CA_FILE"))).toBe(true);
    });
  });
});

describe("TrueNAS TLS CA bundle verification", () => {
  beforeEach(() => {
    warnMessages.length = 0;
    discoverUIConfig.mockResolvedValue(null);
  });

  afterEach(() => {
    delete process.env.TRUENAS_CERT_SHA256;
    delete process.env.TRUENAS_CA_FILE;
    jestObject.clearAllMocks();
  });

  test("rejects malformed TRUENAS_CERT_SHA256 and empty CA PEM files before connecting", async () => {
    process.env.TRUENAS_CERT_SHA256 = "not-a-fingerprint";
    await expect(connectWs({ apiKey: "test-only", timeoutMs: 100 })).rejects.toThrow(/TRUENAS_CERT_SHA256/);
    delete process.env.TRUENAS_CERT_SHA256;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portracker-empty-ca-"));
    const emptyCa = path.join(dir, "empty.pem");
    fs.writeFileSync(emptyCa, "not a certificate");
    try {
      process.env.TRUENAS_CA_FILE = emptyCa;
      await expect(connectWs({ apiKey: "test-only", timeoutMs: 100 })).rejects.toThrow(/PEM certificate/);
      process.env.TRUENAS_CA_FILE = "nonexistent-truenas-ca-file.pem";
      await expect(connectWs({ apiKey: "test-only", timeoutMs: 100 })).rejects.toThrow(/TRUENAS_CA_FILE/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifies CA bundle and rejects untrusted certificates without sending API key", async () => {
    await withTlsFixture(async ({ dir, certFile, logins }) => {
      process.env.TRUENAS_CA_FILE = certFile;
      const ok = await connectWs({ apiKey: "test-only", timeoutMs: 1500 });
      ok.closeFn();
      expect(logins).toHaveLength(1);

      const other = createSelfSignedCert(dir, "other");
      process.env.TRUENAS_CA_FILE = other.certFile;
      await expect(connectWs({ apiKey: "test-only", timeoutMs: 1500 })).rejects.toThrow(/TRUENAS_CA_FILE|TRUENAS_CERT_SHA256/);
      expect(logins).toHaveLength(1);
    }, "localhost");
  });

  test("preserves TLS CA SAN error over subsequent endpoint timeouts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portracker-tls-san-"));
    const tlsServer = await startTlsServer(dir, "san", "truenas.example", "DNS:truenas.example");
    const blackholeSockets = new Set();
    const blackhole = net.createServer((socket) => {
      blackholeSockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => blackholeSockets.delete(socket));
    });
    blackhole.listen(0, "127.0.0.1");
    await once(blackhole, "listening");
    try {
      generateWebSocketURLs.mockReturnValue([
        `wss://127.0.0.1:${tlsServer.port}/websocket`,
        `wss://127.0.0.1:${blackhole.address().port}/websocket`,
      ]);
      process.env.TRUENAS_CA_FILE = tlsServer.certFile;
      await expect(connectWs({ apiKey: "test-only", timeoutMs: 400 })).rejects.toThrow(/TRUENAS_WS_BASE|TRUENAS_CA_FILE/);
      expect(tlsServer.logins).toHaveLength(0);
    } finally {
      blackholeSockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => blackhole.close(resolve));
      await tlsServer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces both TRUENAS_CA_FILE and TRUENAS_CERT_SHA256 when both are set", async () => {
    await withTlsFixture(async ({ dir, certFile, fingerprint, logins }) => {
      process.env.TRUENAS_CA_FILE = certFile;
      process.env.TRUENAS_CERT_SHA256 = fingerprint;
      const session = await connectWs({ apiKey: "test-only", timeoutMs: 1500 });
      session.closeFn();
      expect(logins).toHaveLength(1);

      process.env.TRUENAS_CERT_SHA256 = "CD".repeat(32);
      await expect(connectWs({ apiKey: "test-only", timeoutMs: 1500 })).rejects.toThrow(/TRUENAS_CERT_SHA256/);
      expect(logins).toHaveLength(1);

      const other = createSelfSignedCert(dir, "other2");
      process.env.TRUENAS_CA_FILE = other.certFile;
      process.env.TRUENAS_CERT_SHA256 = fingerprint;
      await expect(connectWs({ apiKey: "test-only", timeoutMs: 1500 })).rejects.toThrow(/TRUENAS_CA_FILE|TRUENAS_CERT_SHA256/);
      expect(logins).toHaveLength(1);
    }, "localhost");
  });
});
