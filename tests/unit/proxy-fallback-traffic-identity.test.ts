import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.OMNIROUTE_RETRY_BACKOFF_MS = "0";
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-proxy-fallback-id-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "PROXY_AUTO_SELECT_ENABLED",
];
const savedEnv = Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of PROXY_ENV_KEYS) delete process.env[key];

const core = await import("../../src/lib/db/core.ts");
const proxiesDb = await import("../../src/lib/db/proxies.ts");
const settingsDb = await import("../../src/lib/db/settings.ts");
const trafficDb = await import("../../src/lib/db/proxyTraffic.ts");
const fallback = await import("../../open-sse/utils/proxyFallback.ts");
const { proxyFetch } = await import("../../open-sse/utils/proxyFetch.ts");

function clearProxyTables() {
  const db = core.getDbInstance();
  db.prepare("DELETE FROM proxy_assignments").run();
  db.prepare("DELETE FROM proxy_registry").run();
  db.prepare("DELETE FROM proxy_payload_traffic").run();
  settingsDb.bumpProxyConfigGeneration();
}

test.afterEach(() => {
  fallback.__setProxyFallbackTestHooks(null);
  fallback.clearProxyFallbackCache();
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
  clearProxyTables();
});

test.after(() => {
  fallback.__setProxyFallbackTestHooks(null);
  fallback.clearProxyFallbackCache();
  trafficDb.flushPayloadTraffic();
  core.resetDbInstance();
  for (const key of PROXY_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test(
  "automatic fallback to a registry proxy records under registry:<id> across probe, cache, and single-flight",
  { timeout: 5000 },
  async () => {
    process.env.PROXY_AUTO_SELECT_ENABLED = "true";
    const db = core.getDbInstance();
    // Create two distinct registry entries with the SAME host/port/credentials;
    // assign the second as global so identity must be carried from candidate collection
    // (not reverse-inferred from URL).
    const first = await proxiesDb.createProxy({
      name: "Shared Endpoint First",
      type: "http",
      host: "203.0.113.10",
      port: 8080,
      username: "shared-user",
      password: "shared-pass",
    });
    const second = await proxiesDb.createProxy({
      name: "Shared Endpoint Global",
      type: "http",
      host: "203.0.113.10",
      port: 8080,
      username: "shared-user",
      password: "shared-pass",
    });
    await proxiesDb.assignProxyToScope("global", null, second.id);

    let probeCount = 0;
    fallback.__setProxyFallbackTestHooks({
      testSingleProxy: async () => {
        probeCount++;
        return { ok: true, latencyMs: 5 };
      },
    });

    const failingThenSucceeding = () => {
      let attempt = 0;
      return async () => {
        attempt++;
        if (attempt <= 2) {
          const err = new Error("fetch failed: ECONNREFUSED") as Error & { code?: string };
          err.code = "ECONNREFUSED";
          throw err;
        }
        return new Response("hello");
      };
    };

    // 1. Cold probe via proxyFetch automatic fallback
    const res1 = await proxyFetch(
      "https://api.example.invalid/v1/models",
      { method: "POST", body: "abc" },
      { undiciFetch: failingThenSucceeding() }
    );
    assert.equal(await res1.text(), "hello");
    assert.equal(probeCount, 1);

    // 2. Warm cache hit — must NOT re-probe and MUST keep registry:<second.id>
    const res2 = await proxyFetch(
      "https://api.example.invalid/v1/models",
      { method: "POST", body: "defg" },
      { undiciFetch: failingThenSucceeding() }
    );
    assert.equal(await res2.text(), "hello");
    assert.equal(probeCount, 1, "second call must reuse PROXY_FALLBACK_CACHE");

    // 3. Concurrent single-flight probes on a fresh cache key preserve registry:<second.id>
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => {
      releaseProbe = r;
    });
    fallback.__setProxyFallbackTestHooks({
      testSingleProxy: async () => {
        probeCount++;
        await probeGate;
        return { ok: true, latencyMs: 4 };
      },
    });
    const pA = fallback.findWorkingProxyCandidate(
      "concurrent.example.invalid",
      "https://concurrent.example.invalid/v1/chat"
    );
    const pB = fallback.findWorkingProxyCandidate(
      "concurrent.example.invalid",
      "https://concurrent.example.invalid/v1/chat"
    );
    releaseProbe();
    const [candA, candB] = await Promise.all([pA, pB]);
    assert.equal(probeCount, 2, "concurrent callers must share one inflight probe");
    assert.equal(candA?.proxyId, second.id);
    assert.equal(candB?.proxyId, second.id);
    assert.notEqual(candA?.proxyId, first.id);

    const summary = trafficDb.getProxyTraffic(db);
    const regRow = summary.items.find((item) => item.key === `registry:${second.id}`);
    assert.ok(regRow, `expected registry:${second.id} row, got: ${JSON.stringify(summary.items)}`);
    assert.equal(regRow.kind, "registry");
    assert.equal(regRow.proxyId, second.id);
    assert.equal(regRow.attempts, 2);
    assert.equal(regRow.uploadBytes, 7);
    assert.equal(regRow.downloadBytes, 10);
    assert.equal(regRow.completedDownloads, 2);
    assert.equal(
      summary.items.filter((item) => item.kind === "legacy").length,
      0,
      "registry fallback must not split into a legacy:<hmac> row"
    );
  }
);

test(
  "non-registry automatic fallback proxy still records under legacy:<digest>",
  { timeout: 5000 },
  async () => {
    process.env.PROXY_AUTO_SELECT_ENABLED = "true";
    const db = core.getDbInstance();

    // Non-registry candidate (e.g., 1proxy or env proxy — proxyId absent)
    fallback.__setProxyFallbackTestHooks({
      getProxyCandidates: async () => ["http://envuser:envpass@198.51.100.25:3128"],
      testSingleProxy: async () => ({ ok: true, latencyMs: 7 }),
    });

    let attempt = 0;
    const res = await proxyFetch(
      "https://api.example.invalid/v1/legacy",
      { method: "POST", body: "ping" },
      {
        undiciFetch: async () => {
          attempt++;
          if (attempt <= 2) {
            const err = new Error("fetch failed: ECONNREFUSED") as Error & { code?: string };
            err.code = "ECONNREFUSED";
            throw err;
          }
          return new Response("pong!");
        },
      }
    );
    assert.equal(await res.text(), "pong!");

    const summary = trafficDb.getProxyTraffic(db);
    const legacyRows = summary.items.filter((item) => item.kind === "legacy");
    assert.equal(legacyRows.length, 1);
    assert.ok(legacyRows[0].key.startsWith("legacy:"));
    assert.equal(legacyRows[0].proxyId, null);
    assert.equal(legacyRows[0].uploadBytes, 4);
    assert.equal(legacyRows[0].downloadBytes, 5);
    assert.equal(legacyRows[0].completedDownloads, 1);
    assert.equal(summary.items.filter((item) => item.kind === "registry").length, 0);
  }
);

test(
  "selectWorkingProxyFallback and resolveProxyForConnection preserve proxyId for registry proxies and omit it for env proxies",
  { timeout: 5000 },
  async () => {
    process.env.PROXY_AUTO_SELECT_ENABLED = "true";
    const db = core.getDbInstance();

    // 1. Registry proxy selected by selectWorkingProxyFallback + settings.resolveProxyForConnection
    const reg = await proxiesDb.createProxy({
      name: "Fallback Registry Proxy",
      type: "http",
      host: "203.0.113.88",
      port: 8888,
      username: "ruser",
      password: "rpass",
    });

    fallback.__setProxyFallbackTestHooks({
      testSingleProxy: async () => ({ ok: true, latencyMs: 9 }),
    });

    const directFallback = await fallback.selectWorkingProxyFallback("conn-reg");
    assert.ok(directFallback?.proxy);
    assert.equal(directFallback.proxy.proxyId, reg.id);
    assert.deepEqual(trafficDb.trafficRoute(directFallback.proxy, db), {
      key: `registry:${reg.id}`,
      proxyId: reg.id,
      kind: "registry",
    });

    const resolved = await settingsDb.resolveProxyForConnection("nonexistent-conn-id");
    assert.equal(resolved.level, "autoSelect");
    assert.equal((resolved.proxy as { proxyId?: string })?.proxyId, reg.id);
    assert.equal((resolved.proxy as { family?: string })?.family, "auto");
    assert.deepEqual(trafficDb.trafficRoute(resolved.proxy, db), {
      key: `registry:${reg.id}`,
      proxyId: reg.id,
      kind: "registry",
    });

    // 2. Env proxy (non-registry): no proxyId -> classified as legacy:<digest>
    clearProxyTables();
    fallback.clearProxyFallbackCache();
    process.env.HTTPS_PROXY = "http://env-only.invalid:9000";

    const envFallback = await fallback.selectWorkingProxyFallback("conn-env");
    assert.ok(envFallback?.proxy);
    assert.equal(envFallback.proxy.proxyId, undefined);
    const envRoute = trafficDb.trafficRoute(envFallback.proxy, db);
    assert.equal(envRoute.kind, "legacy");
    assert.equal(envRoute.proxyId, null);
    assert.ok(envRoute.key.startsWith("legacy:"));
  }
);
