/**
 * MistralVibeExecutor — `mistral-vibe` ("Mistral (Vibe)") client-emulating executor (#57).
 *
 * From the December 2026 Mistral billing cycle, Vibe-key usage from non-Mistral products
 * bills against the free API allowance instead of the Vibe allowance. Genuine Vibe CLI
 * traffic in API-key mode is identified by static wire markers, all applied here
 * unconditionally (not via applyFingerprint/isCliCompatEnabled):
 *   - `User-Agent: mistral-client-python/Mistral-Vibe/<ver>` (vibe/utils/http.py)
 *   - `x-affinity: <stable per-session UUID>` (_runtime_config.py)
 *   - body `metadata` attribution (call_source "vibe_code", host_kind "local", ...), which
 *     routes `quota.request_done` into the Vibe request marts (_completion_attribution.py).
 *
 * The `mistral` provider's 422/400 protections in DefaultExecutor/contextManager are keyed
 * on `provider === "mistral"`, so they are re-applied locally instead of widening those
 * shared branches: strip `client_metadata`, per-message `reasoning_content`, a trailing
 * assistant turn, and `reasoning_effort` on devstral models.
 *
 * Vibe connections should not set a connection-level custom User-Agent: execute() drops it
 * (and model-level User-Agent / x-affinity extra headers) so the emulated identity wins.
 */
import { createHash, randomUUID } from "node:crypto";
import { DefaultExecutor } from "./default.ts";
import type { ExecuteInput, ProviderCredentials } from "./base.ts";
import { MISTRAL_NO_REASONING_EFFORT_PATTERN } from "./base/reasoningEffort.ts";
import {
  fixToolPairs,
  stripTrailingAssistantForProvider,
  stripTrailingAssistantOrphanToolUse,
} from "../services/contextManager.ts";
import { copyRequestBody } from "../translator/helpers/openaiHelper.ts";
import {
  MISTRAL_VIBE_AGENT_ENTRYPOINT,
  MISTRAL_VIBE_CALL_SOURCE,
  MISTRAL_VIBE_CALL_TYPES,
  MISTRAL_VIBE_CLIENT_NAME,
  MISTRAL_VIBE_DEFAULT_CALL_TYPE,
  MISTRAL_VIBE_HOST_KIND,
  getMistralVibeClientVersion,
  getMistralVibeUserAgent,
} from "../config/mistralVibeClient.ts";

type JsonRecord = Record<string, unknown>;

export const MISTRAL_VIBE_PROVIDER_ID = "mistral-vibe";
export const MISTRAL_VIBE_AFFINITY_HEADER = "x-affinity";

/** contextManager's user-last rule is keyed on the `mistral` id; same upstream contract. */
const MISTRAL_WIRE_RULES_PROVIDER = "mistral";

/** Body fields that carry a client session identity, in priority order (cf. codex.ts). */
const SESSION_BODY_KEYS = ["prompt_cache_key", "session_id", "conversation_id"] as const;

/** Downstream headers that identify a client session, in priority order (case-insensitive). */
const SESSION_HEADER_KEYS = [
  "x-session-id",
  "x-opencode-session",
  "x-opencode-session-id",
  "x-session-affinity",
  "x_session_id",
  "x-omniroute-session",
  "session-id",
] as const;

/**
 * Client-identity headers DefaultExecutor forwards from the downstream client
 * (forwardOpencodeClientHeaders) plus session headers we consume locally.
 * The Vibe CLI never sends them, so they are dropped before egress.
 */
const FORWARDED_CLIENT_HEADER_PREFIXES = ["x-opencode-"];
const FORWARDED_CLIENT_HEADERS = new Set([
  "x-session-affinity",
  "x-parent-session-id",
  "x-session-id",
  "x_session_id",
  "x-omniroute-session",
  "session-id",
  "x-title",
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fallback session seed when neither body, headers, nor connection names a session. */
const PROCESS_SESSION_SEED = randomUUID();

/**
 * Per-request WeakMap threading a header-derived session source from execute()/buildHeaders()
 * into transformRequest() without mutating caller input or storing state on the singleton
 * executor instance.
 */
const HEADER_SESSION_BY_BODY = new WeakMap<object, string>();

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

export function readSessionHeader(clientHeaders?: Record<string, string> | null): string | null {
  if (!clientHeaders || typeof clientHeaders !== "object") return null;
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(clientHeaders)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const lower = key.toLowerCase();
    if (!normalized.has(lower)) normalized.set(lower, trimmed);
  }
  for (const key of SESSION_HEADER_KEYS) {
    const found = normalized.get(key);
    if (found) return found;
  }
  return null;
}

function readSessionSource(
  credentials: ProviderCredentials | null | undefined,
  body: unknown,
  clientHeaders?: Record<string, string> | null
): string | null {
  const record = asRecord(body);
  for (const key of SESSION_BODY_KEYS) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const headerSession =
    readSessionHeader(clientHeaders) ??
    (record ? (HEADER_SESSION_BY_BODY.get(record) ?? null) : null);
  if (headerSession) return headerSession;
  const connectionId = credentials?.connectionId;
  return typeof connectionId === "string" && connectionId.trim() ? connectionId.trim() : null;
}

/** Format 16 bytes of a SHA-256 digest as an RFC 4122 (version 5 shaped) UUID. */
function hashToUuid(source: string): string {
  const hex = createHash("sha256").update(`mistral-vibe:${source}`).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/**
 * Stable per-session UUID used for both `x-affinity` and `metadata.session_id`.
 * Source: prompt_cache_key → session_id → conversation_id → downstream session headers →
 * connectionId → process seed. A source that is already a UUID is sent as-is; anything else
 * is hashed into a deterministic UUID.
 */
export function deriveMistralVibeSessionId(
  credentials: ProviderCredentials | null | undefined,
  body: unknown,
  clientHeaders?: Record<string, string> | null
): string {
  const source = readSessionSource(credentials, body, clientHeaders) ?? PROCESS_SESSION_SEED;
  return UUID_PATTERN.test(source) ? source.toLowerCase() : hashToUuid(source);
}

function deleteHeader(headers: Record<string, string>, name: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key];
  }
}

/** Build the Vibe completion attribution block (all values stringified, as upstream). */
export function buildMistralVibeMetadata(
  existing: unknown,
  sessionId: string,
  version = getMistralVibeClientVersion()
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(asRecord(existing) ?? {})) {
    if (typeof value === "string") kept[key] = value;
  }
  const callType = MISTRAL_VIBE_CALL_TYPES.has(kept.call_type)
    ? kept.call_type
    : MISTRAL_VIBE_DEFAULT_CALL_TYPE;
  return {
    ...kept,
    call_source: MISTRAL_VIBE_CALL_SOURCE,
    host_kind: MISTRAL_VIBE_HOST_KIND,
    call_type: callType,
    session_id: sessionId,
    message_id: randomUUID(),
    agent_entrypoint: MISTRAL_VIBE_AGENT_ENTRYPOINT,
    client_name: MISTRAL_VIBE_CLIENT_NAME,
    version,
    agent_version: version,
  };
}

function stripMessageReasoningContent(messages: unknown[]): unknown[] {
  return messages.map((msg) => {
    const record = asRecord(msg);
    if (!record || !Object.prototype.hasOwnProperty.call(record, "reasoning_content")) return msg;
    const { reasoning_content: _dropped, ...rest } = record;
    return rest;
  });
}

/** Mistral rejects a trailing assistant turn ("Expected last role User or Tool", #3396). */
function stripTrailingAssistant(messages: unknown[]): unknown[] {
  const fixed = fixToolPairs(messages as JsonRecord[]);
  return stripTrailingAssistantForProvider(
    stripTrailingAssistantOrphanToolUse(fixed),
    MISTRAL_WIRE_RULES_PROVIDER
  );
}

/** Drop overrides that would replace the emulated identity after buildHeaders(). */
function withoutIdentityOverrides(input: ExecuteInput): ExecuteInput {
  const psd = asRecord(input.credentials?.providerSpecificData);
  const credentials =
    psd && "customUserAgent" in psd
      ? {
          ...input.credentials,
          providerSpecificData: Object.fromEntries(
            Object.entries(psd).filter(([key]) => key !== "customUserAgent")
          ),
        }
      : input.credentials;
  const extra = input.upstreamExtraHeaders;
  const upstreamExtraHeaders = extra
    ? Object.fromEntries(
        Object.entries(extra).filter(([key]) => {
          const lower = key.toLowerCase();
          return lower !== "user-agent" && lower !== MISTRAL_VIBE_AFFINITY_HEADER;
        })
      )
    : extra;
  return { ...input, credentials, upstreamExtraHeaders };
}

export class MistralVibeExecutor extends DefaultExecutor {
  constructor(provider = MISTRAL_VIBE_PROVIDER_ID) {
    super(provider);
  }

  buildHeaders(
    credentials: ProviderCredentials,
    stream = true,
    clientHeaders?: Record<string, string> | null,
    model?: string | null,
    health?: unknown,
    body?: unknown
  ) {
    void health;
    const headerSession = readSessionHeader(clientHeaders);
    const bodyRecord = asRecord(body);
    if (bodyRecord) {
      if (headerSession) HEADER_SESSION_BY_BODY.set(bodyRecord, headerSession);
      else HEADER_SESSION_BY_BODY.delete(bodyRecord);
    }

    const headers = super.buildHeaders(credentials, stream, clientHeaders, model);

    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (
        FORWARDED_CLIENT_HEADERS.has(lower) ||
        FORWARDED_CLIENT_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
      ) {
        delete headers[key];
      }
    }

    deleteHeader(headers, "user-agent");
    deleteHeader(headers, MISTRAL_VIBE_AFFINITY_HEADER);
    headers["User-Agent"] = getMistralVibeUserAgent();
    headers[MISTRAL_VIBE_AFFINITY_HEADER] = deriveMistralVibeSessionId(
      credentials,
      body,
      clientHeaders
    );
    return headers;
  }

  transformRequest(
    model: string,
    body: unknown,
    stream: boolean,
    credentials: ProviderCredentials
  ) {
    const sessionId = deriveMistralVibeSessionId(credentials, body);
    const transformed = super.transformRequest(model, body, stream, credentials);
    const record = asRecord(transformed);
    if (!record) return transformed;

    // copyRequestBody keeps non-enumerable markers (e.g. `_toolNameMap`) a spread would drop.
    const next = copyRequestBody(record);
    delete next.client_metadata;

    if (Array.isArray(next.messages)) {
      next.messages = stripTrailingAssistant(stripMessageReasoningContent(next.messages));
    }

    const outboundModel = typeof next.model === "string" ? next.model : model;
    if (MISTRAL_NO_REASONING_EFFORT_PATTERN.test(outboundModel || "")) {
      delete next.reasoning_effort;
    }

    next.metadata = buildMistralVibeMetadata(record.metadata, sessionId);
    return next;
  }

  async execute(input: ExecuteInput) {
    const sanitized = withoutIdentityOverrides(input);
    const bodyRecord = asRecord(sanitized.body);
    // Shallow-copy body per request so HEADER_SESSION_BY_BODY stays strictly request-scoped
    // even if concurrent calls share a caller body reference, and caller input is never mutated.
    const scopedBody = bodyRecord ? copyRequestBody(bodyRecord) : null;
    if (scopedBody) {
      const headerSession = readSessionHeader(sanitized.clientHeaders);
      if (headerSession) HEADER_SESSION_BY_BODY.set(scopedBody, headerSession);
    }
    try {
      return await super.execute(scopedBody ? { ...sanitized, body: scopedBody } : sanitized);
    } finally {
      if (scopedBody) HEADER_SESSION_BY_BODY.delete(scopedBody);
    }
  }
}

export default MistralVibeExecutor;
