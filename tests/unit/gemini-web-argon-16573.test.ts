// #16573 — Opt-in gemini-4-argon model support and fail-closed UI mode selection
// verification for gemini-web.
//
// `gemini-4-argon` stays absent from `gemini_webProvider.models` and fails closed
// as an unknown model in `GeminiWebExecutor` unless `OMNIROUTE_GEMINI_WEB_ARGON_ENABLED`
// is enabled (`1` / `true` / `yes`), because its Gemini Web UI mode-menu selectors
// have not been checked against a live Gemini account.

import test from "node:test";
import assert from "node:assert/strict";

const { GeminiWebExecutor } = await import("../../open-sse/executors/gemini-web.ts");
const { GEMINI_WEB_UNSUPPORTED_CONTROL_CODE } =
  await import("../../open-sse/executors/gemini-web/capabilities.ts");
const { GEMINI_WEB_MODEL_MODES, resolveGeminiModelMode } =
  await import("../../open-sse/executors/gemini-web/modeSelection.ts");
const { GEMINI_WEB_ARGON_ENV, GEMINI_WEB_ARGON_MODEL, isGeminiWebArgonEnabled } =
  await import("../../open-sse/config/providers/registry/gemini/web/index.ts");
const { supportsReasoning, supportsToolCalling } =
  await import("../../src/lib/modelCapabilities.ts");

const ARGON_ENV = "OMNIROUTE_GEMINI_WEB_ARGON_ENABLED";

type Call = { fn: string; args: unknown[] };

interface SelectorScriptEntry {
  found: boolean;
  text?: string | null;
}

interface PageScript {
  selectors?: Record<string, SelectorScriptEntry>;
}

interface ErrorBodyLike {
  error: { message: string; type: string; code: string };
}

async function withArgonEnv<T>(value: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const previous = process.env[ARGON_ENV];
  if (value === undefined) delete process.env[ARGON_ENV];
  else process.env[ARGON_ENV] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[ARGON_ENV];
    else process.env[ARGON_ENV] = previous;
  }
}

function makeFakePlaywright(calls: Call[], script: PageScript = {}) {
  return {
    newContext: async (opts: unknown) => {
      calls.push({ fn: "newContext", args: [opts] });
      return {
        addCookies: async (cookies: unknown) => {
          calls.push({ fn: "addCookies", args: [cookies] });
        },
        cookies: async () => [],
        newPage: async () => ({
          on: (event: string) => {
            calls.push({ fn: "page.on", args: [event] });
          },
          goto: async (url: string, opts2: unknown) => {
            calls.push({ fn: "goto", args: [url, opts2] });
          },
          waitForTimeout: async (ms: number) => {
            calls.push({ fn: "waitForTimeout", args: [ms] });
          },
          waitForSelector: async (selector: string, opts2: unknown) => {
            calls.push({ fn: "waitForSelector", args: [selector, opts2] });
            if (selector.includes(".ql-editor")) {
              return {
                click: async () => {
                  calls.push({ fn: "editor.click", args: [] });
                },
              };
            }
            const entry = script.selectors?.[selector];
            if (!entry || !entry.found) return null;
            return {
              click: async () => {
                calls.push({ fn: "mode.click", args: [selector] });
              },
              textContent: async () => entry.text ?? null,
            };
          },
          keyboard: {
            type: async (text: string, opts2: unknown) => {
              calls.push({ fn: "keyboard.type", args: [text, opts2] });
            },
            press: async (key: string) => {
              calls.push({ fn: "keyboard.press", args: [key] });
            },
          },
        }),
      };
    },
    close: async () => {
      calls.push({ fn: "browser.close", args: [] });
    },
  };
}

async function runWithFakePage(
  model: string,
  script: PageScript
): Promise<{ calls: Call[]; status: number; body: ErrorBodyLike | Record<string, unknown> }> {
  const playwright = await import("playwright");
  const originalLaunch = playwright.chromium.launch;
  const calls: Call[] = [];
  playwright.chromium.launch = (async () =>
    makeFakePlaywright(calls, script)) as unknown as typeof originalLaunch;
  try {
    const executor = new GeminiWebExecutor();
    const result = await executor.execute({
      model,
      body: { messages: [{ role: "user", content: "What is 2+2?" }], stream: false },
      stream: false,
      credentials: { apiKey: "__Secure-1PSID=fake" },
      signal: AbortSignal.timeout(5000),
      log: null,
    });
    const body = (await result.response.json()) as ErrorBodyLike | Record<string, unknown>;
    return { calls, status: result.response.status, body };
  } finally {
    playwright.chromium.launch = originalLaunch;
  }
}

function argonConfirmedScript(text = "Gemini 4 Argon"): PageScript {
  const descriptor = GEMINI_WEB_MODEL_MODES["gemini-4-argon"];
  assert.ok(descriptor?.toggleSelector && descriptor?.activeIndicatorSelector);
  return {
    selectors: {
      [descriptor.toggleSelector]: { found: true },
      [descriptor.activeIndicatorSelector]: { found: true, text },
    },
  };
}

test("#16573: opt-in gate accepts 1/true/yes (case-insensitive) and rejects off values", async () => {
  assert.equal(GEMINI_WEB_ARGON_ENV, ARGON_ENV);
  assert.equal(GEMINI_WEB_ARGON_MODEL.id, "gemini-4-argon");
  assert.equal(GEMINI_WEB_ARGON_MODEL.name, "Gemini 4 Argon");
  assert.equal(GEMINI_WEB_ARGON_MODEL.toolCalling, false);
  assert.equal(GEMINI_WEB_ARGON_MODEL.supportsReasoning, false);

  for (const enabledVal of ["1", "true", "TRUE", "yes", " YES "]) {
    await withArgonEnv(enabledVal, () => {
      assert.equal(isGeminiWebArgonEnabled(), true, `expected ${enabledVal} to enable argon`);
      assert.ok(resolveGeminiModelMode("gemini-4-argon"), "mode descriptor should resolve");
    });
  }

  for (const disabledVal of [undefined, "", "0", "false", "no"]) {
    await withArgonEnv(disabledVal, () => {
      assert.equal(
        isGeminiWebArgonEnabled(),
        false,
        `expected ${String(disabledVal)} to disable argon`
      );
      assert.equal(resolveGeminiModelMode("gemini-4-argon"), null);
    });
  }
});

test("#16573: registry includes gemini-4-argon with non-reasoning/non-native-tool caps only when opted in", async () => {
  await withArgonEnv("1", async () => {
    const mod =
      await import("../../open-sse/config/providers/registry/gemini/web/index.ts?argon-caps=on");
    const argon = mod.gemini_webProvider.models.find((m) => m.id === "gemini-4-argon");
    assert.ok(argon);
    assert.equal(argon.name, "Gemini 4 Argon");
    assert.equal(argon.toolCalling, false);
    assert.equal(argon.supportsReasoning, false);
  });

  await withArgonEnv(undefined, async () => {
    const mod =
      await import("../../open-sse/config/providers/registry/gemini/web/index.ts?argon-caps=unset");
    assert.equal(
      mod.gemini_webProvider.models.some((m) => m.id === "gemini-4-argon"),
      false
    );
  });

  // Even for gemini-4-argon, when queried against gemini-web, capabilities stay
  // conservatively disabled when unadvertised or when resolved with the registry entry.
  assert.equal(supportsReasoning({ provider: "gemini-web", model: "gemini-3.1-pro" }), false);
  assert.equal(supportsToolCalling({ provider: "gemini-web", model: "gemini-3.1-pro" }), false);
});

test("#16573: gemini-4-argon stays an unknown model while its opt-in switch is off", async () => {
  for (const value of [undefined, "0", "false", ""]) {
    const { status, calls, body } = await withArgonEnv(value, () =>
      runWithFakePage("gemini-4-argon", argonConfirmedScript())
    );
    assert.equal(status, 400, `switch=${String(value)} must reject gemini-4-argon as unknown`);
    assert.equal((body as ErrorBodyLike).error.code, GEMINI_WEB_UNSUPPORTED_CONTROL_CODE);
    assert.match((body as ErrorBodyLike).error.message, /not one of the advertised/);
    assert.equal(
      calls.some((c) => c.fn === "mode.click"),
      false,
      "with the switch off no mode switch is attempted"
    );
    assert.equal(
      calls.some((c) => c.fn === "editor.click"),
      false
    );
  }
});

test("#16573: gemini-4-argon model-mode read-back confirmed lets request proceed", async () => {
  const { status, calls } = await withArgonEnv("1", () =>
    runWithFakePage("gemini-4-argon", argonConfirmedScript("Gemini 4 Argon"))
  );

  assert.equal(
    status,
    502,
    "a CONFIRMED mode switch for gemini-4-argon must proceed to the prompt, not 400"
  );
  assert.ok(calls.some((c) => c.fn === "mode.click"));
  assert.ok(calls.some((c) => c.fn === "editor.click"));
});

test("#16573: gemini-4-argon fails closed with 400 when mode control is missing or indicator mismatches", async () => {
  const missingControl = await withArgonEnv("1", () => runWithFakePage("gemini-4-argon", {}));
  assert.equal(missingControl.status, 400);
  assert.equal(
    (missingControl.body as ErrorBodyLike).error.code,
    GEMINI_WEB_UNSUPPORTED_CONTROL_CODE
  );
  assert.equal(
    missingControl.calls.some((c) => c.fn === "editor.click"),
    false
  );

  const mismatchedIndicator = await withArgonEnv("1", () =>
    runWithFakePage("gemini-4-argon", argonConfirmedScript("Gemini 3.1 Pro"))
  );
  assert.equal(mismatchedIndicator.status, 400);
  assert.equal(
    (mismatchedIndicator.body as ErrorBodyLike).error.code,
    GEMINI_WEB_UNSUPPORTED_CONTROL_CODE
  );
  assert.equal(
    mismatchedIndicator.calls.some((c) => c.fn === "editor.click"),
    false
  );
});

test("#16573/#13381: default gemini-3.1-pro skips mode toggle while non-default models require read-back", async () => {
  const runDefault = await runWithFakePage("gemini-3.1-pro", {});
  assert.equal(runDefault.status, 502);
  assert.equal(
    runDefault.calls.some((c) => c.fn === "mode.click"),
    false
  );
  assert.ok(runDefault.calls.some((c) => c.fn === "editor.click"));

  const runUnconfirmedFlash = await runWithFakePage("gemini-3.7-flash", {});
  assert.equal(runUnconfirmedFlash.status, 400);
  assert.equal(
    (runUnconfirmedFlash.body as ErrorBodyLike).error.code,
    GEMINI_WEB_UNSUPPORTED_CONTROL_CODE
  );
  assert.equal(
    runUnconfirmedFlash.calls.some((c) => c.fn === "editor.click"),
    false
  );
});
