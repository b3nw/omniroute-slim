/**
 * Single-use, short-lived tickets for public remote OAuth connection links.
 *
 * The dashboard generates a ticket and shares a public URL
 * (`/connect/{provider}/{token}`). A third party opens it and completes either
 * the browser-driven Codex device flow (`browser_device`) or a hosted
 * code-paste PKCE flow such as Claude Code (`code_paste`). The public
 * completion endpoint claims + completes the ticket before persisting the
 * connection. The dashboard polls the ticket status so it can notify + refresh
 * once the remote login finishes.
 *
 * Security invariants:
 * - PKCE secrets (`codeVerifier`, `state`) stay strictly server-side inside the
 *   ticket store and are never returned to callers or visitor pages.
 * - Tickets are single-use via `claimDeviceFlowTicket` and expire after 24h.
 * - Per-token completion rate limiting runs before claiming a ticket so spam
 *   cannot claim or mutate a valid pending ticket.
 *
 * Backed by an in-memory `globalThis` map, mirroring the existing
 * `__codexCallbackState` pattern in the OAuth route. Trade-off: tickets do not
 * survive a restart and are not shared across instances — acceptable for a
 * 24-hour, single-use link.
 */
import { randomBytes } from "crypto";

export const TICKET_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (decoupled from upstream short-lived codes)
export const COMPLETION_RATE_LIMIT_MAX = 10;
export const COMPLETION_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_RATE_LIMIT_ENTRIES = 1000;
const RATE_LIMIT_PRUNE_INTERVAL_MS = 30 * 1000;

const STORE_KEY = "__codexDeviceFlowTickets";
const RATE_LIMIT_STORE_KEY = "__deviceFlowCompletionRateLimits";
let lastRateLimitPruneAt = 0;

export type DeviceFlowTicketStatus = "pending" | "claimed" | "completed";
export type DeviceFlowKind = "browser_device" | "code_paste";

export interface DeviceFlowPkce {
  codeVerifier: string;
  state: string;
  redirectUri: string;
  authUrl: string;
}

export interface CreateDeviceFlowTicketOptions {
  flowKind?: DeviceFlowKind;
  pkce?: DeviceFlowPkce;
}

export interface DeviceFlowTicketResult {
  connectionId: string;
  email: string | null;
}

export interface DeviceFlowTicket {
  token: string;
  provider: string;
  flowKind: DeviceFlowKind;
  /** Optional target connection to update instead of creating a new one. */
  connectionId?: string;
  /** Server-side PKCE data for `code_paste` flows. Never serialize to clients. */
  pkce?: DeviceFlowPkce;
  /** Epoch ms. */
  expiresAt: number;
  status: DeviceFlowTicketStatus;
  /** Populated once the flow completes and the connection is persisted. */
  result?: DeviceFlowTicketResult;
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

export type CompletionRateLimitAllowed = { allowed: true; remaining: number };
export type CompletionRateLimitBlocked = { allowed: false; retryAfterSeconds: number };
export type CompletionRateLimitResult = CompletionRateLimitAllowed | CompletionRateLimitBlocked;

/** Type guard compatible with both strictNullChecks: true and false. */
export function isCompletionRateLimitBlocked(
  result: CompletionRateLimitResult
): result is CompletionRateLimitBlocked {
  return !result.allowed;
}

function store(): Map<string, DeviceFlowTicket> {
  const g = globalThis as unknown as { [STORE_KEY]?: Map<string, DeviceFlowTicket> };
  if (!g[STORE_KEY]) g[STORE_KEY] = new Map<string, DeviceFlowTicket>();
  return g[STORE_KEY]!;
}

function rateLimitStore(): Map<string, RateLimitEntry> {
  const g = globalThis as unknown as { [RATE_LIMIT_STORE_KEY]?: Map<string, RateLimitEntry> };
  if (!g[RATE_LIMIT_STORE_KEY]) g[RATE_LIMIT_STORE_KEY] = new Map<string, RateLimitEntry>();
  return g[RATE_LIMIT_STORE_KEY]!;
}

function clearRateLimitForTicket(token: string, provider?: string): void {
  const rl = rateLimitStore();
  if (provider) rl.delete(`${provider}:${token}`);
  rl.delete(token);
}

function prune(): void {
  const now = Date.now();
  const map = store();
  for (const [token, ticket] of map) {
    if (ticket.expiresAt <= now) {
      map.delete(token);
      clearRateLimitForTicket(token, ticket.provider);
    }
  }
}

function pruneRateLimits(now: number, force = false): void {
  const map = rateLimitStore();
  if (
    !force &&
    map.size < 256 &&
    lastRateLimitPruneAt !== 0 &&
    now >= lastRateLimitPruneAt &&
    now - lastRateLimitPruneAt < RATE_LIMIT_PRUNE_INTERVAL_MS
  ) {
    return;
  }
  lastRateLimitPruneAt = now;
  for (const [key, entry] of map) {
    if (entry.resetAt <= now) map.delete(key);
  }
}

/**
 * Check and record a public completion attempt for `token` (optionally scoped
 * by `provider`). Must be called AFTER verifying a live pending ticket and
 * BEFORE `claimDeviceFlowTicket` so unknown tokens cannot bloat memory and
 * rate-limited spam never claims or alters a valid pending ticket.
 */
export function checkDeviceFlowCompletionRateLimit(
  token: string,
  provider?: string
): CompletionRateLimitResult {
  const now = Date.now();
  pruneRateLimits(now);
  const map = rateLimitStore();
  const key = provider ? `${provider}:${token}` : token;
  const entry = map.get(key);

  if (entry && entry.resetAt > now) {
    if (entry.count >= COMPLETION_RATE_LIMIT_MAX) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    entry.count += 1;
    return { allowed: true, remaining: COMPLETION_RATE_LIMIT_MAX - entry.count };
  }

  if (!entry && map.size >= MAX_RATE_LIMIT_ENTRIES) {
    pruneRateLimits(now, true);
    while (map.size >= MAX_RATE_LIMIT_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  map.set(key, { count: 1, resetAt: now + COMPLETION_RATE_LIMIT_WINDOW_MS });
  return { allowed: true, remaining: COMPLETION_RATE_LIMIT_MAX - 1 };
}

/** Clear per-token completion rate-limit counters (tests only). */
export function resetDeviceFlowRateLimitForTests(): void {
  lastRateLimitPruneAt = 0;
  rateLimitStore().clear();
}

/** Expose current rate-limit map size for unit/security tests. */
export function getDeviceFlowRateLimitSizeForTests(): number {
  return rateLimitStore().size;
}

/** Create a ticket and return its opaque token + expiry. */
export function createDeviceFlowTicket(
  provider: string,
  connectionId?: string,
  options?: CreateDeviceFlowTicketOptions
): { token: string; expiresAt: number } {
  prune();
  const token = randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + TICKET_TTL_MS;
  const flowKind: DeviceFlowKind = options?.flowKind ?? "browser_device";
  store().set(token, {
    token,
    provider,
    flowKind,
    connectionId,
    ...(options?.pkce ? { pkce: options.pkce } : {}),
    expiresAt,
    status: "pending",
  });
  return { token, expiresAt };
}

/** Return a ticket if it exists and has not expired (any status). */
export function peekDeviceFlowTicket(token: string): DeviceFlowTicket | null {
  prune();
  const ticket = store().get(token);
  if (!ticket || ticket.expiresAt <= Date.now()) return null;
  return ticket;
}

/**
 * Claim a still-pending ticket for the given provider so the flow can be
 * completed exactly once. Marks it "claimed" to reject concurrent/duplicate
 * submissions. Returns the ticket, or null if invalid/expired/used/wrong-provider.
 */
export function claimDeviceFlowTicket(token: string, provider: string): DeviceFlowTicket | null {
  const ticket = peekDeviceFlowTicket(token);
  if (!ticket || ticket.provider !== provider || ticket.status !== "pending") return null;
  ticket.status = "claimed";
  return ticket;
}

/** Mark a claimed ticket completed and record the resulting connection. */
export function completeDeviceFlowTicket(token: string, result: DeviceFlowTicketResult): void {
  const ticket = store().get(token);
  if (!ticket) return;
  ticket.status = "completed";
  ticket.result = result;
  clearRateLimitForTicket(token, ticket.provider);
}

/** Revert a claimed ticket back to pending so the visitor can retry after a failure. */
export function releaseDeviceFlowTicket(token: string): void {
  const ticket = store().get(token);
  if (ticket && ticket.status === "claimed") ticket.status = "pending";
}

/** Revoke/remove a ticket immediately (e.g. bound target connection deleted). */
export function revokeDeviceFlowTicket(token: string): void {
  const ticket = store().get(token);
  store().delete(token);
  clearRateLimitForTicket(token, ticket?.provider);
}

/**
 * Status for the dashboard poll. Returns "expired" when the ticket is gone
 * (missing, past its TTL, or belonging to another provider when
 * `expectedProvider` is supplied), otherwise the live status + result.
 */
export function getDeviceFlowTicketStatus(
  token: string,
  expectedProvider?: string
): {
  status: DeviceFlowTicketStatus | "expired";
  result: DeviceFlowTicketResult | null;
} {
  const ticket = peekDeviceFlowTicket(token);
  if (!ticket || (expectedProvider && ticket.provider !== expectedProvider)) {
    return { status: "expired", result: null };
  }
  return { status: ticket.status, result: ticket.result ?? null };
}
