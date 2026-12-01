import test from "node:test";
import assert from "node:assert/strict";

import { privateRegistryEntries } from "../../open-sse/extensions/registry.ts";
import { privateOAuthProviders } from "@/extensions/oauthProviders";
import { privateOAuthConstants } from "@/extensions/oauthConstants";
import { privateOAuthMetadata } from "@/extensions/oauthMetadata";
import { privateOAuthTestConfig } from "@/extensions/oauthTestConfig";
import { privateModalSteps } from "@/extensions/modalSteps";
import { privateProviderIconAliases } from "@/extensions/icons";
import { privateModelDiscovery } from "@/extensions/modelDiscovery";
import { privateModelsDevProviderMap } from "@/extensions/modelsDevProviders";

import { REGISTRY } from "../../open-sse/config/providers/index.ts";
import type { RegistryEntry } from "../../open-sse/config/providers/shared.ts";
import { hasPerModelQuota } from "../../open-sse/services/accountFallback.ts";
import { isQuotaExhaustionResponse } from "../../open-sse/services/combo/quotaExhaustion.ts";
import { resolveProviderModelAlias } from "../../open-sse/services/model.ts";
import {
  getAccessToken,
  getRefreshLeadMs,
  supportsTokenRefresh,
} from "../../open-sse/services/tokenRefresh.ts";
import {
  applyComboTargetExhaustion,
  type ApplyComboTargetExhaustionOptions,
} from "../../open-sse/services/combo/targetExhaustion.ts";
import type { ResolvedComboTarget } from "../../open-sse/services/combo/types.ts";
import { DefaultExecutor } from "../../open-sse/executors/default.ts";

import { PROVIDERS } from "@/lib/oauth/providers/index";
import { PROVIDER_CONFIGS } from "@/lib/oauth/constants/oauth";
import { OAUTH_PROVIDERS, getOAuthCallbackMetadata } from "@/shared/constants/providers/oauth";
import { OAUTH_TEST_CONFIG } from "@/app/api/providers/[id]/test/oauthTestConfig";
import { getLobeProviderIcon } from "@/shared/components/lobeProviderIcons";
import {
  getModelDiscoveryExtension,
  syncExtensionModelsOnConnect,
} from "@/lib/providerModels/extensionDiscovery";
import { MODELS_DEV_PROVIDER_MAP } from "@/lib/modelsDevSync/transform";
import { buildGoogleLoopbackHint } from "@/lib/oauth/utils/googleLoopbackHint";

const registry = REGISTRY as Record<string, RegistryEntry>;

/** Registers a throwaway registry entry for the duration of `fn`. */
async function withEntry(
  id: string,
  hooks: Partial<RegistryEntry>,
  fn: () => unknown | Promise<unknown>
): Promise<void> {
  registry[id] = {
    id,
    format: "openai",
    executor: "default",
    baseUrl: "https://example.invalid",
    ...hooks,
  } as RegistryEntry;
  try {
    await fn();
  } finally {
    delete registry[id];
  }
}

// ── Fallback stubs ────────────────────────────────────────────────────────────

test("open-sse/extensions fallback stub exports an empty registry list", () => {
  assert.ok(Array.isArray(privateRegistryEntries));
  assert.equal(privateRegistryEntries.length, 0);
});

test("src/extensions fallback stubs export empty maps", () => {
  for (const [name, value] of Object.entries({
    privateOAuthProviders,
    privateOAuthConstants,
    privateOAuthMetadata,
    privateOAuthTestConfig,
    privateModalSteps,
    privateProviderIconAliases,
    privateModelDiscovery,
    privateModelsDevProviderMap,
  })) {
    assert.deepEqual(value, {}, `${name} must be empty in core builds`);
  }
});

test("models.dev provider map keeps its built-in targets with the empty extension stub", () => {
  assert.deepEqual(MODELS_DEV_PROVIDER_MAP.openai, ["openai", "cx"]);
  assert.deepEqual(MODELS_DEV_PROVIDER_MAP.google, ["gemini"]);
});

// ── model discovery extension ─────────────────────────────────────────────────

test("model discovery extensions resolve by own provider key only", () => {
  assert.equal(getModelDiscoveryExtension("openai"), null);
  assert.equal(getModelDiscoveryExtension("constructor"), null);

  const id = "test-hooks-model-discovery";
  const extension = { discoverModels: async () => null };
  privateModelDiscovery[id] = extension;
  try {
    assert.equal(getModelDiscoveryExtension(id), extension);
  } finally {
    delete privateModelDiscovery[id];
  }
});

test("syncExtensionModelsOnConnect runs discovery only for opted-in extensions", async () => {
  const id = "test-hooks-model-sync";
  const calls: Array<Record<string, unknown>> = [];
  privateModelDiscovery[id] = {
    discoverModels: async (context) => {
      calls.push(context);
      return null;
    },
  };
  try {
    await syncExtensionModelsOnConnect(id, "conn-1");
    assert.equal(calls.length, 0, "extensions without syncOnConnect are not synced");

    privateModelDiscovery[id].syncOnConnect = true;
    await syncExtensionModelsOnConnect(id, undefined);
    assert.equal(calls.length, 0, "a missing connection id is a no-op");

    // No live models and no fallback: nothing is persisted.
    await syncExtensionModelsOnConnect(id, "conn-1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].provider, id);
    assert.equal(calls[0].connectionId, "conn-1");
    assert.equal(calls[0].forceRefresh, false);
    assert.equal(typeof calls[0].fetch, "function");
  } finally {
    delete privateModelDiscovery[id];
  }
});

// ── OAuth callback metadata ───────────────────────────────────────────────────

test("OAuth catalog callback metadata defaults off and honors extension flags", () => {
  assert.deepEqual(getOAuthCallbackMetadata("unknown-provider"), {});
  assert.deepEqual(getOAuthCallbackMetadata("constructor"), {});
  assert.deepEqual(getOAuthCallbackMetadata("github"), {
    requiresLoopbackCallback: false,
    googleOAuth: false,
  });

  const id = "test-hooks-loopback-callback";
  const catalog = OAUTH_PROVIDERS as Record<string, unknown>;
  catalog[id] = { id, name: "Loopback Test", requiresLoopbackCallback: true, googleOAuth: true };
  try {
    assert.deepEqual(getOAuthCallbackMetadata(id), {
      requiresLoopbackCallback: true,
      googleOAuth: true,
    });
  } finally {
    delete catalog[id];
  }
});

test("Google loopback hint uses the provider's loopback callback path", () => {
  const location = { hostname: "192.168.1.20", port: "20128", protocol: "http:" };
  assert.equal(
    buildGoogleLoopbackHint("antigravity", location).redirectUri,
    "http://127.0.0.1:20128/callback"
  );
  assert.equal(
    buildGoogleLoopbackHint("test-provider", location, "/auth/callback").redirectUri,
    "http://127.0.0.1:20128/auth/callback"
  );
});

test("core catalogs keep their built-in entries with empty extension stubs merged in", () => {
  assert.ok("claude" in REGISTRY);
  assert.ok("claude" in PROVIDERS);
  assert.ok("codex" in PROVIDERS);
  assert.ok("claude" in PROVIDER_CONFIGS);
  assert.ok("github" in OAUTH_PROVIDERS);
  assert.ok(typeof OAUTH_TEST_CONFIG === "object" && OAUTH_TEST_CONFIG !== null);
  // Prototype keys never resolve to an icon through the merged alias map.
  assert.equal(getLobeProviderIcon("constructor"), null);
  assert.notEqual(getLobeProviderIcon("openai"), null);
});

// ── DefaultExecutor: skipUpstreamRetry + normalizeErrorResponse ───────────────

async function captureExecuteInput(
  id: string,
  inputSkip: boolean | undefined
): Promise<Record<string, unknown> | null> {
  const executor = new DefaultExecutor(id);
  let captured: Record<string, unknown> | null = null;
  (executor as unknown as Record<string, unknown>).executeWithSessionPool = async (
    input: Record<string, unknown>
  ) => {
    captured = input;
    return { response: new Response("ok", { status: 200 }) };
  };
  await executor.execute({ credentials: {}, skipUpstreamRetry: inputSkip } as never);
  return captured;
}

test("skipUpstreamRetry entry hook applies even when the caller passes false", async () => {
  const id = "test-hooks-skip-retry";
  await withEntry(id, { skipUpstreamRetry: true }, async () => {
    // Production callers always pass a boolean (usually false), never undefined.
    assert.equal((await captureExecuteInput(id, false))?.skipUpstreamRetry, true);
    assert.equal((await captureExecuteInput(id, undefined))?.skipUpstreamRetry, true);
    assert.equal((await captureExecuteInput(id, true))?.skipUpstreamRetry, true);
  });
});

test("skipUpstreamRetry is additive: caller opt-in survives an entry without the hook", async () => {
  const id = "test-hooks-skip-retry-absent";
  await withEntry(id, {}, async () => {
    assert.equal((await captureExecuteInput(id, true))?.skipUpstreamRetry, true);
    assert.equal((await captureExecuteInput(id, false))?.skipUpstreamRetry, false);
    assert.equal((await captureExecuteInput(id, undefined))?.skipUpstreamRetry, false);
  });
});

test("normalizeErrorResponse rewrites non-OK responses only", async () => {
  const id = "test-hooks-normalize-error";
  let calls = 0;
  await withEntry(
    id,
    {
      normalizeErrorResponse: (res) => {
        calls++;
        return new Response("normalized", { status: 429, statusText: String(res.status) });
      },
    },
    async () => {
      const executor = new DefaultExecutor(id);
      let upstreamStatus = 503;
      (executor as unknown as Record<string, unknown>).executeWithSessionPool = async () => ({
        response: new Response("upstream", { status: upstreamStatus }),
      });

      const failed = await executor.execute({ credentials: {} } as never);
      assert.equal(failed.response.status, 429);
      assert.equal(await failed.response.text(), "normalized");
      assert.equal(calls, 1);

      upstreamStatus = 200;
      const ok = await executor.execute({ credentials: {} } as never);
      assert.equal(await ok.response.text(), "upstream");
      assert.equal(calls, 1, "OK responses must not be normalized");
    }
  );
});

// ── accountFallback: hasPerModelQuota ─────────────────────────────────────────

test("hasPerModelQuota entry hook overrides the provider heuristics", async () => {
  const id = "test-hooks-per-model-quota";
  await withEntry(id, { hasPerModelQuota: true }, () => {
    assert.equal(hasPerModelQuota(id), true);
  });
  await withEntry(id, { hasPerModelQuota: false }, () => {
    assert.equal(hasPerModelQuota(id), false);
  });
});

// ── quotaExhaustion: isQuotaExhaustion ────────────────────────────────────────

function quotaResponse(body: unknown, status = 429): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("isQuotaExhaustion hook receives parsed text and the structured upstream error", async () => {
  const id = "test-hooks-quota-sync";
  let seen: { text: string; structuredError: unknown } | null = null;
  await withEntry(
    id,
    {
      isQuotaExhaustion: (_res, text, structuredError) => {
        seen = { text, structuredError };
        const details = (structuredError as { details?: Array<{ reason?: string }> })?.details;
        return details?.[0]?.reason === "QUOTA_DEPLETED";
      },
    },
    async () => {
      const body = {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "quota depleted",
          details: [{ reason: "QUOTA_DEPLETED" }],
        },
      };
      assert.equal(await isQuotaExhaustionResponse(quotaResponse(body), id, "m"), true);
      assert.equal(seen?.text, "quota depleted");
      assert.deepEqual(seen?.structuredError, body.error);
    }
  );
});

test("isQuotaExhaustion hook may be async and is awaited", async () => {
  const id = "test-hooks-quota-async";
  await withEntry(
    id,
    {
      isQuotaExhaustion: async (res) => {
        const body = (await res.clone().json()) as { error?: { status?: string } };
        return body.error?.status === "RESOURCE_EXHAUSTED";
      },
    },
    async () => {
      const exhausted = quotaResponse({ error: { status: "RESOURCE_EXHAUSTED" } });
      const transient = quotaResponse({ error: { status: "RATE_LIMITED" } });
      assert.equal(await isQuotaExhaustionResponse(exhausted, id, "m"), true);
      assert.equal(await isQuotaExhaustionResponse(transient, id, "m"), false);
    }
  );
});

// ── targetExhaustion: exhaustionScope ─────────────────────────────────────────

function exhaustionOpts(
  overrides: Partial<ApplyComboTargetExhaustionOptions> = {}
): ApplyComboTargetExhaustionOptions {
  const noop = () => {};
  return {
    result: { status: 429 },
    fallbackResult: {} as ApplyComboTargetExhaustionOptions["fallbackResult"],
    errorText: "rate limited",
    rawModel: "m",
    isTokenLimitBreach: false,
    allAccountsRateLimited: false,
    requestScopedFailure: false,
    sets: {
      exhaustedProviders: new Set<string>(),
      exhaustedConnections: new Set<string>(),
      transientRateLimitedProviders: new Set<string>(),
    },
    log: { info: noop, warn: noop, debug: noop, error: noop } as never,
    tag: "COMBO-TEST",
    exhaustedLogLevel: "info",
    ...overrides,
  };
}

function comboTarget(provider: string): ResolvedComboTarget {
  return { provider, model: "m", connectionId: "conn-1" } as ResolvedComboTarget;
}

test("exhaustionScope 'connection' marks only the failing connection on a rate-limit 429", async () => {
  const id = "test-hooks-scope-connection";
  await withEntry(id, { exhaustionScope: "connection" }, () => {
    const opts = exhaustionOpts();
    assert.equal(applyComboTargetExhaustion(comboTarget(id), opts), true);
    assert.ok(opts.sets.exhaustedConnections.has(`${id}:conn-1`));
    assert.ok(!opts.sets.exhaustedProviders.has(id));
  });
});

test("exhaustionScope 'connection' ignores request-scoped 429s", async () => {
  const id = "test-hooks-scope-connection-request";
  await withEntry(id, { exhaustionScope: "connection" }, () => {
    const flagged = exhaustionOpts({ requestScopedFailure: true });
    applyComboTargetExhaustion(comboTarget(id), flagged);
    assert.equal(flagged.sets.exhaustedConnections.size, 0);
    assert.equal(flagged.sets.exhaustedProviders.size, 0);

    const structured = exhaustionOpts({ structuredError: { code: "context_length_exceeded" } });
    applyComboTargetExhaustion(comboTarget(id), structured);
    assert.equal(structured.sets.exhaustedConnections.size, 0);
    assert.equal(structured.sets.exhaustedProviders.size, 0);

    const tokenLimit = exhaustionOpts({ isTokenLimitBreach: true });
    applyComboTargetExhaustion(comboTarget(id), tokenLimit);
    assert.equal(tokenLimit.sets.exhaustedConnections.size, 0);
  });
});

test("exhaustionScope 'provider' exhausts the whole provider even with per-model quota", async () => {
  const id = "test-hooks-scope-provider";
  await withEntry(id, { exhaustionScope: "provider", hasPerModelQuota: true }, () => {
    const opts = exhaustionOpts();
    assert.equal(applyComboTargetExhaustion(comboTarget(id), opts), true);
    assert.ok(opts.sets.exhaustedProviders.has(id));
    assert.equal(opts.sets.exhaustedConnections.size, 0);

    const requestScoped = exhaustionOpts({ requestScopedFailure: true });
    applyComboTargetExhaustion(comboTarget(id), requestScoped);
    assert.equal(requestScoped.sets.exhaustedProviders.size, 0);
  });
});

test("entries without exhaustionScope keep the default 429 classification", async () => {
  const id = "test-hooks-scope-absent";
  await withEntry(id, { hasPerModelQuota: true }, () => {
    const opts = exhaustionOpts();
    assert.equal(applyComboTargetExhaustion(comboTarget(id), opts), false);
    assert.equal(opts.sets.exhaustedConnections.size, 0);
    assert.equal(opts.sets.exhaustedProviders.size, 0);
    assert.ok(opts.sets.transientRateLimitedProviders.has(id));
  });
});

// ── model aliases ─────────────────────────────────────────────────────────────

test("modelAliases entry hook resolves provider-scoped aliases", async () => {
  const id = "test-hooks-model-aliases";
  await withEntry(id, { modelAliases: { "alias-model": "canonical-model" } }, () => {
    assert.equal(resolveProviderModelAlias(id, "alias-model"), "canonical-model");
    assert.equal(resolveProviderModelAlias(id, "other-model"), "other-model");
  });
});

// ── token refresh ─────────────────────────────────────────────────────────────

test("refreshTokenHandler and refreshLeadMs entry hooks drive token refresh", async () => {
  const id = "test-hooks-refresh-handler";
  const calls: Array<Record<string, unknown>> = [];
  await withEntry(
    id,
    {
      refreshLeadMs: 90_000,
      refreshTokenHandler: async (credentials) => {
        calls.push(credentials);
        return {
          accessToken: "new-access",
          refreshToken: "rotated-refresh",
          expiresIn: 3600,
          providerSpecificData: { region: "test" },
        };
      },
    },
    async () => {
      assert.equal(getRefreshLeadMs(id), 90_000);
      assert.equal(supportsTokenRefresh(id), true);

      const result = await getAccessToken(id, { refreshToken: "old-refresh" }, null);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].refreshToken, "old-refresh");
      assert.equal(result?.accessToken, "new-access");
      assert.equal(result?.refreshToken, "rotated-refresh");
    }
  );
});

test("refreshTokenHandler may signal an unrecoverable refresh error", async () => {
  const id = "test-hooks-refresh-unrecoverable";
  await withEntry(
    id,
    {
      refreshTokenHandler: async () => ({
        error: "unrecoverable_refresh_error",
        code: "invalid_grant",
      }),
    },
    async () => {
      const result = await getAccessToken(id, { refreshToken: "dead-refresh" }, null);
      assert.equal(result?.error, "unrecoverable_refresh_error");
      assert.equal(result?.code, "invalid_grant");
    }
  );
});

test("per-flow OAuth client credentials override the provider config end-to-end", async () => {
  const id = "test-hooks-oauth-client-credentials";
  const seen: Record<string, unknown> = {};
  const oauthProviders = PROVIDERS as Record<string, unknown>;
  oauthProviders[id] = {
    config: { clientId: "built-in-id", clientSecret: "built-in-secret" },
    flowType: "authorization_code_pkce",
    buildAuthUrl: (config: { clientId: string }) =>
      `https://auth.example.test/authorize?client_id=${config.clientId}`,
    exchangeToken: async (config: { clientId: string; clientSecret: string }) => {
      seen.exchangeConfig = config;
      return { access_token: "access" };
    },
    mapTokens: (tokens: { access_token: string }, _extra: unknown, context: unknown) => {
      seen.mapContext = context;
      return { accessToken: tokens.access_token };
    },
  };
  try {
    const { generateAuthData, exchangeTokens } = await import("@/lib/oauth/providers");

    assert.match(
      String(generateAuthData(id, "http://localhost/callback").authUrl),
      /client_id=built-in-id$/
    );
    const customAuthData = generateAuthData(id, "http://localhost/callback", {
      clientId: " custom-id ",
    });
    assert.match(String(customAuthData.authUrl), /client_id=custom-id$/);

    await exchangeTokens(id, "code", "http://localhost/callback", "verifier", undefined, {
      clientId: "custom-id",
      clientSecret: "custom-secret",
    });
    assert.deepEqual(seen.exchangeConfig, {
      clientId: "custom-id",
      clientSecret: "custom-secret",
    });
    assert.deepEqual(seen.mapContext, { clientId: "custom-id", clientSecret: "custom-secret" });

    // Blank overrides keep the built-in credentials.
    await exchangeTokens(id, "code", "http://localhost/callback", "verifier", undefined, {
      clientId: "  ",
    });
    assert.deepEqual(seen.exchangeConfig, {
      clientId: "built-in-id",
      clientSecret: "built-in-secret",
    });
  } finally {
    delete oauthProviders[id];
  }
});
