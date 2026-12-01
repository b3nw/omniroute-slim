import test from "node:test";
import assert from "node:assert/strict";

import {
  createDeviceFlowTicket,
  peekDeviceFlowTicket,
  claimDeviceFlowTicket,
  completeDeviceFlowTicket,
  releaseDeviceFlowTicket,
  getDeviceFlowTicketStatus,
  TICKET_TTL_MS,
} from "@/lib/oauth/deviceFlowTickets";

test("createDeviceFlowTicket returns a token + future expiry and starts pending", () => {
  const { token, expiresAt } = createDeviceFlowTicket("codex", "conn-1");
  assert.ok(token.length >= 32);
  assert.ok(expiresAt > Date.now());

  const ticket = peekDeviceFlowTicket(token);
  assert.ok(ticket);
  assert.equal(ticket!.provider, "codex");
  assert.equal(ticket!.connectionId, "conn-1");
  assert.equal(ticket!.status, "pending");
});

test("claimDeviceFlowTicket is single-use (second claim rejected)", () => {
  const { token } = createDeviceFlowTicket("codex");
  const first = claimDeviceFlowTicket(token, "codex");
  assert.ok(first);
  assert.equal(first!.status, "claimed");

  // Second claim must fail — it is no longer pending.
  assert.equal(claimDeviceFlowTicket(token, "codex"), null);
});

test("complete records the result and surfaces it via status", () => {
  const { token } = createDeviceFlowTicket("codex");
  claimDeviceFlowTicket(token, "codex");
  completeDeviceFlowTicket(token, { connectionId: "c-9", email: "u@example.com" });

  const status = getDeviceFlowTicketStatus(token);
  assert.equal(status.status, "completed");
  assert.deepEqual(status.result, { connectionId: "c-9", email: "u@example.com" });
});

test("release reverts a claimed ticket to pending so the visitor can retry", () => {
  const { token } = createDeviceFlowTicket("codex");
  claimDeviceFlowTicket(token, "codex");
  releaseDeviceFlowTicket(token);

  assert.equal(getDeviceFlowTicketStatus(token).status, "pending");
  // Claimable again after release.
  assert.ok(claimDeviceFlowTicket(token, "codex"));
});

test("claimDeviceFlowTicket rejects a provider mismatch without claiming", () => {
  const { token } = createDeviceFlowTicket("codex");
  assert.equal(claimDeviceFlowTicket(token, "claude"), null);
  // Still pending + claimable for the correct provider.
  assert.equal(peekDeviceFlowTicket(token)!.status, "pending");
  assert.ok(claimDeviceFlowTicket(token, "codex"));
});

test("status is 'expired' for unknown tokens", () => {
  assert.equal(peekDeviceFlowTicket("nope"), null);
  assert.equal(getDeviceFlowTicketStatus("nope").status, "expired");
  assert.equal(claimDeviceFlowTicket("nope", "codex"), null);
});

test("TICKET_TTL_MS is 24 hours", () => {
  assert.equal(TICKET_TTL_MS, 24 * 60 * 60 * 1000);
});

test("createDeviceFlowTicket sets expiresAt to now + TICKET_TTL_MS", () => {
  const before = Date.now();
  const { expiresAt } = createDeviceFlowTicket("codex");
  const after = Date.now();
  assert.ok(expiresAt >= before + TICKET_TTL_MS);
  assert.ok(expiresAt <= after + TICKET_TTL_MS);
});

test("ticket stays pending and claimable well past 15 minutes", (t) => {
  const baseNow = Date.now();
  const clock = t.mock.method(Date, "now", () => baseNow);
  const { token } = createDeviceFlowTicket("codex");

  clock.mock.mockImplementation(() => baseNow + 16 * 60 * 1000);
  assert.equal(peekDeviceFlowTicket(token)!.status, "pending");
  assert.equal(getDeviceFlowTicketStatus(token).status, "pending");

  clock.mock.mockImplementation(() => baseNow + TICKET_TTL_MS - 1);
  assert.equal(getDeviceFlowTicketStatus(token).status, "pending");
  assert.ok(claimDeviceFlowTicket(token, "codex"));
});

test("ticket expires at 24 hours", (t) => {
  const baseNow = Date.now();
  const clock = t.mock.method(Date, "now", () => baseNow);
  const { token } = createDeviceFlowTicket("codex");

  clock.mock.mockImplementation(() => baseNow + TICKET_TTL_MS);
  assert.equal(peekDeviceFlowTicket(token), null);
  assert.equal(getDeviceFlowTicketStatus(token).status, "expired");
  assert.equal(claimDeviceFlowTicket(token, "codex"), null);
});
