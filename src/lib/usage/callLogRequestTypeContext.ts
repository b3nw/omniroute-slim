import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, timingSafeEqual } from "node:crypto";

export const INTERNAL_REQUEST_TYPE_MODEL_TEST = "model-test";
export const INTERNAL_REQUEST_TYPE_COMBO_TEST = "combo-test";
export const INTERNAL_REQUEST_TYPE_CONNECTION_TEST = "connection-test";

export const INTERNAL_REQUEST_TAG_TOKEN_HEADER = "x-omniroute-internal-tag-token";
export const INTERNAL_REQUEST_TAG_TYPE_HEADER = "x-omniroute-internal-tag-type";

export type VerifiedInternalRequestType =
  typeof INTERNAL_REQUEST_TYPE_MODEL_TEST | typeof INTERNAL_REQUEST_TYPE_COMBO_TEST;

const LOOPBACK_TAG_TYPES: ReadonlySet<string> = new Set([
  INTERNAL_REQUEST_TYPE_MODEL_TEST,
  INTERNAL_REQUEST_TYPE_COMBO_TEST,
]);

type CallLogRequestTypeState = {
  storage: AsyncLocalStorage<string>;
  token: string;
};

declare global {
  var __omnirouteCallLogRequestTypeState: CallLogRequestTypeState | undefined;
}

// Next.js compiles route handlers into separate bundles, each with its own module
// instance. Pin the ALS and the loopback proof token on globalThis so a tag set by one
// route bundle (combos/test, model tests) is seen by the /v1/* bundles and by
// saveCallLog in the same process. The token is random per process and never derived
// from configuration, so external callers cannot forge it.
const state = (globalThis.__omnirouteCallLogRequestTypeState ??= {
  storage: new AsyncLocalStorage<string>(),
  token: randomBytes(32).toString("hex"),
});

/**
 * Tag every call log / pending request emitted inside `fn` with an internal request
 * type (e.g. "model-test"). Read back by saveCallLog and trackPendingRequest so the
 * /dashboard/logs "Hide internal" filter can drop test traffic without threading a
 * parameter through every handler.
 */
export function runWithCallLogRequestType<T>(requestType: string, fn: () => T): T {
  return state.storage.run(requestType, fn);
}

export function getCallLogRequestTypeContext(): string | null {
  return state.storage.getStore() || null;
}

/** Headers proving an in-process HTTP loopback request is an internal test. */
export function buildInternalRequestTagHeaders(
  requestType: VerifiedInternalRequestType
): Record<string, string> {
  return {
    [INTERNAL_REQUEST_TAG_TOKEN_HEADER]: state.token,
    [INTERNAL_REQUEST_TAG_TYPE_HEADER]: requestType,
  };
}

type HeaderSource = Headers | Record<string, string | string[] | undefined> | null | undefined;

function readHeader(headers: HeaderSource, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    return typeof value === "string" ? value : null;
  }
  return null;
}

function tokenMatches(candidate: string): boolean {
  const expected = Buffer.from(state.token, "utf8");
  const actual = Buffer.from(candidate, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/**
 * Returns the internal request type only when the request carries this process's
 * secret tag token; spoofed `X-Internal-Test` / type headers alone never qualify.
 */
export function resolveVerifiedInternalRequestType(
  request: { headers?: HeaderSource } | null | undefined
): VerifiedInternalRequestType | null {
  const headers = request?.headers;
  const token = readHeader(headers, INTERNAL_REQUEST_TAG_TOKEN_HEADER);
  const type = readHeader(headers, INTERNAL_REQUEST_TAG_TYPE_HEADER);
  if (!token || !type || !LOOPBACK_TAG_TYPES.has(type)) return null;
  if (!tokenMatches(token)) return null;
  return type as VerifiedInternalRequestType;
}
