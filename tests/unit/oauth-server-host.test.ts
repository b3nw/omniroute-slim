/**
 * PKCE loopback callback server bind address: all interfaces by default,
 * loopback-only when the provider's redirect URI is registered as 127.0.0.1.
 *
 * Run: node --import tsx/esm --test tests/unit/oauth-server-host.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startLocalServer } from "../../src/lib/oauth/utils/server.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

async function boundAddress(host?: string): Promise<string> {
  const { server, close } = await startLocalServer(() => {}, 0, host);
  try {
    return (server.address() as { address: string }).address;
  } finally {
    close();
  }
}

test("startLocalServer binds all interfaces by default", async () => {
  assert.equal(await boundAddress(), "0.0.0.0");
});

test("startLocalServer binds loopback only when asked for 127.0.0.1", async () => {
  assert.equal(await boundAddress("127.0.0.1"), "127.0.0.1");
});

test("loopback-bound server still delivers the callback params", async () => {
  let received: Record<string, string> | null = null;
  const { port, close } = await startLocalServer(
    (params) => {
      received = params;
    },
    0,
    "127.0.0.1"
  );
  try {
    const res = await fetch(`http://127.0.0.1:${port}/auth/callback?code=abc&state=xyz`);
    assert.equal(res.status, 200);
    await res.text();
    assert.deepEqual(received, { code: "abc", state: "xyz" });
  } finally {
    close();
  }
});

test("start-callback-server binds loopback only for 127.0.0.1 callback hosts", () => {
  const routeSource = fs.readFileSync(
    path.join(here, "../../src/app/api/oauth/[provider]/[action]/route.ts"),
    "utf8"
  );
  assert.match(
    routeSource,
    /startLocalServer\([\s\S]*?serverPort,\s*callbackHost === "127\.0\.0\.1" \? "127\.0\.0\.1" : "0\.0\.0\.0"\s*\)/
  );
});
