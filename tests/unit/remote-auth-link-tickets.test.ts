import test from "node:test";
import assert from "node:assert/strict";

import {
  createDeviceFlowTicket,
  peekDeviceFlowTicket,
  getDeviceFlowTicketStatus,
  checkDeviceFlowCompletionRateLimit,
  resetDeviceFlowRateLimitForTests,
} from "../../src/lib/oauth/deviceFlowTickets.ts";

test.beforeEach(() => {
  resetDeviceFlowRateLimitForTests();
});

test("createDeviceFlowTicket defaults flowKind to browser_device for 1-arg and 2-arg calls", () => {
  const oneArg = createDeviceFlowTicket("codex");
  const twoArg = createDeviceFlowTicket("codex", "conn-1");

  const t1 = peekDeviceFlowTicket(oneArg.token);
  const t2 = peekDeviceFlowTicket(twoArg.token);

  assert.ok(t1);
  assert.ok(t2);
  assert.equal(t1.flowKind, "browser_device");
  assert.equal(t1.pkce, undefined);
  assert.equal(t2.flowKind, "browser_device");
  assert.equal(t2.connectionId, "conn-1");
});

test("createDeviceFlowTicket stores code_paste flowKind and pkce server-side without returning secrets", () => {
  const pkce = {
    codeVerifier: "verifier-secret-123",
    state: "state-secret-456",
    redirectUri: "https://platform.claude.com/oauth/code/callback",
    authUrl: "https://claude.ai/oauth/authorize?code=true",
  };

  const created = createDeviceFlowTicket("claude", "conn-42", {
    flowKind: "code_paste",
    pkce,
  });

  assert.deepEqual(Object.keys(created).sort(), ["expiresAt", "token"]);
  assert.equal("codeVerifier" in created, false);
  assert.equal("state" in created, false);
  assert.equal("pkce" in created, false);

  const stored = peekDeviceFlowTicket(created.token);
  assert.ok(stored);
  assert.equal(stored.provider, "claude");
  assert.equal(stored.connectionId, "conn-42");
  assert.equal(stored.flowKind, "code_paste");
  assert.deepEqual(stored.pkce, pkce);
});

test("getDeviceFlowTicketStatus returns expired on provider mismatch when expectedProvider is supplied", () => {
  const { token } = createDeviceFlowTicket("claude", undefined, {
    flowKind: "code_paste",
  });

  assert.equal(getDeviceFlowTicketStatus(token, "claude").status, "pending");
  assert.deepEqual(getDeviceFlowTicketStatus(token, "codex"), {
    status: "expired",
    result: null,
  });
  // Backward-compatible 1-arg call still works.
  assert.equal(getDeviceFlowTicketStatus(token).status, "pending");
});

test("per-token rate limiting caps completion attempts at 10 per 5 minutes without altering pending ticket", (t) => {
  const baseNow = Date.now();
  const clock = t.mock.method(Date, "now", () => baseNow);

  const { token } = createDeviceFlowTicket("claude");
  const { token: otherToken } = createDeviceFlowTicket("claude");

  for (let i = 0; i < 10; i++) {
    const res = checkDeviceFlowCompletionRateLimit(token);
    assert.equal(res.allowed, true, `attempt ${i + 1} should be allowed`);
  }

  const blocked = checkDeviceFlowCompletionRateLimit(token);
  assert.equal(blocked.allowed, false);
  assert.ok(
    !blocked.allowed && blocked.retryAfterSeconds > 0,
    "blocked result must include positive retryAfterSeconds"
  );

  // Other token is unaffected.
  assert.equal(checkDeviceFlowCompletionRateLimit(otherToken).allowed, true);

  // Pending ticket must remain completely untouched.
  assert.equal(peekDeviceFlowTicket(token)?.status, "pending");

  // After the 5-minute window expires, attempts are allowed again.
  clock.mock.mockImplementation(() => baseNow + 5 * 60 * 1000 + 1);
  assert.equal(checkDeviceFlowCompletionRateLimit(token).allowed, true);
});
