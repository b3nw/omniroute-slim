import test from "node:test";
import assert from "node:assert/strict";

import {
  getConnectionAllowedModels,
  getConnectionExcludedModels,
  hasEligibleConnectionForModel,
  isModelAdvertisedByConnection,
  isModelAllowedByConnection,
  isModelExcludedByConnection,
  normalizeAllowedModelPatterns,
  normalizeExcludedModelPatterns,
} from "../../src/domain/connectionModelRules.ts";

// Optional 3rd `providerId` argument (R11 [P1]); typed loosely so the RED run still parses.
const excluded = isModelExcludedByConnection as (
  modelId: unknown,
  providerSpecificData: unknown,
  providerId?: string | null
) => boolean;
const allowed = isModelAllowedByConnection as typeof excluded;
const advertised = isModelAdvertisedByConnection as (
  modelId: unknown,
  ids: ReadonlySet<string> | null | undefined,
  providerId?: string | null
) => boolean;

test("normalizeExcludedModelPatterns accepts arrays and CSV strings, trims values, and removes duplicates", () => {
  assert.deepEqual(normalizeExcludedModelPatterns([" gpt-4o* ", "gpt-4o*", "", "**"]), ["gpt-4o*"]);
  assert.deepEqual(normalizeExcludedModelPatterns("gpt-4.1*, gpt-4o*, gpt-4.1*"), [
    "gpt-4.1*",
    "gpt-4o*",
  ]);
});

test("isModelExcludedByConnection matches both provider-scoped and raw model ids", () => {
  const providerSpecificData = {
    excludedModels: ["gpt-4o*", "claude-opus-*"],
  };

  assert.equal(isModelExcludedByConnection("openai/gpt-4o-mini", providerSpecificData), true);
  assert.equal(isModelExcludedByConnection("gpt-4o-mini", providerSpecificData), true);
  assert.equal(isModelExcludedByConnection("claude-sonnet-4-5", providerSpecificData), false);
});

test("hasEligibleConnectionForModel only returns true when at least one connection can serve the model", () => {
  const connections = [
    { providerSpecificData: { excludedModels: ["gpt-4o*"] } },
    { providerSpecificData: { excludedModels: ["gpt-4.1*"] } },
  ];

  assert.equal(hasEligibleConnectionForModel(connections, "gpt-4o-mini"), true);
  assert.equal(
    hasEligibleConnectionForModel(
      [
        { providerSpecificData: { excludedModels: ["gpt-4o*"] } },
        { providerSpecificData: { excludedModels: ["gpt-4o-mini"] } },
      ],
      "gpt-4o-mini"
    ),
    false
  );
  assert.deepEqual(getConnectionExcludedModels({ excluded_models: ["gpt-4o*"] }), ["gpt-4o*"]);
});

test("isModelAllowedByConnection is open by default when allowedModels is absent or empty", () => {
  for (const providerSpecificData of [
    undefined,
    null,
    {},
    { allowedModels: undefined },
    { allowedModels: null },
    { allowedModels: [] },
    { allowedModels: "" },
    { allowedModels: " , ," },
    { allowedModels: ["**"] },
  ]) {
    assert.equal(
      isModelAllowedByConnection("gpt-4o-mini", providerSpecificData),
      true,
      JSON.stringify(providerSpecificData)
    );
  }
  assert.deepEqual(getConnectionAllowedModels({ allowedModels: [] }), []);
});

test("isModelAllowedByConnection only permits models matching exact or wildcard patterns", () => {
  const providerSpecificData = { allowedModels: ["gpt-6.1-sol", "gpt-5*"] };

  assert.equal(isModelAllowedByConnection("gpt-6.1-sol", providerSpecificData), true);
  assert.equal(isModelAllowedByConnection("gpt-5-mini", providerSpecificData), true);
  assert.equal(isModelAllowedByConnection("openai/gpt-5.2", providerSpecificData), true);
  assert.equal(isModelAllowedByConnection("GPT-5-MINI", providerSpecificData), true);
  assert.equal(isModelAllowedByConnection("gpt-5[1m]", providerSpecificData), true);
  assert.equal(isModelAllowedByConnection("gpt-6.1", providerSpecificData), false);
  assert.equal(isModelAllowedByConnection("gpt-4o", providerSpecificData), false);
  assert.equal(isModelAllowedByConnection("claude-opus-4-5", providerSpecificData), false);
});

test("isModelAllowedByConnection accepts CSV strings and the snake_case alias", () => {
  assert.equal(
    isModelAllowedByConnection("claude-sonnet-4-5", { allowedModels: "gpt-5*, claude-*" }),
    true
  );
  assert.equal(
    isModelAllowedByConnection("gemini-2.5-pro", { allowedModels: "gpt-5*, claude-*" }),
    false
  );
  assert.equal(
    isModelAllowedByConnection("gemini-2.5-pro", { allowed_models: ["gemini-*"] }),
    true
  );
  assert.equal(isModelAllowedByConnection("gpt-5", { allowed_models: ["gemini-*"] }), false);
  assert.deepEqual(getConnectionAllowedModels({ allowed_models: " a*, b ,a*" }), ["a*", "b"]);
  assert.deepEqual(normalizeAllowedModelPatterns([" x ", "x", "", "**", 5]), ["x"]);
});

test("isModelAllowedByConnection: excludedModels takes precedence over allowedModels", () => {
  const providerSpecificData = { allowedModels: ["gpt-5*"], excludedModels: ["gpt-5-pro*"] };

  assert.equal(isModelAllowedByConnection("gpt-5-mini", providerSpecificData), true);
  assert.equal(isModelAllowedByConnection("gpt-5-pro", providerSpecificData), false);
  assert.equal(isModelAllowedByConnection("gpt-5-pro-high", providerSpecificData), false);
  // denylist still applies with no allowlist configured
  assert.equal(isModelAllowedByConnection("gpt-5-pro", { excludedModels: ["gpt-5-pro"] }), false);
});

test("isModelAllowedByConnection does not reject an empty/non-string model id", () => {
  assert.equal(isModelAllowedByConnection("", { allowedModels: ["gpt-5*"] }), true);
  assert.equal(isModelAllowedByConnection(undefined, { allowedModels: ["gpt-5*"] }), true);
});

test("hasEligibleConnectionForModel honours allowedModels and the excludedModels precedence", () => {
  assert.equal(
    hasEligibleConnectionForModel(
      [
        { providerSpecificData: { allowedModels: ["claude-*"] } },
        { providerSpecificData: { allowedModels: ["gpt-5*"], excludedModels: ["gpt-5-pro"] } },
      ],
      "gpt-5-pro"
    ),
    false
  );
  assert.equal(
    hasEligibleConnectionForModel(
      [
        { providerSpecificData: { allowedModels: ["claude-*"] } },
        { providerSpecificData: { allowedModels: ["gpt-5*"] } },
      ],
      "gpt-5-mini"
    ),
    true
  );
  assert.equal(
    hasEligibleConnectionForModel(
      [{ providerSpecificData: { allowedModels: ["claude-*"] } }, { providerSpecificData: {} }],
      "gpt-4o"
    ),
    true
  );
});

// ── R11 [P1] Ollama `base` ↔ `base:latest` rules (both spellings, both directions) ──

test("[P1] an Ollama `:latest` exclusion blocks the bare id via prefix or provider scope", () => {
  const psd = { excludedModels: ["llama3.2:latest"] };
  assert.equal(excluded("ollama-local/llama3.2", psd), true, "ollama-local/ prefix");
  assert.equal(excluded("ollama/llama3.2", psd), true, "ollama/ prefix");
  assert.equal(excluded("llama3.2", psd, "ollama-local"), true, "ollama-local scope");
  assert.equal(excluded("llama3.2", psd, "ollama"), true, "ollama scope");
});

test("[P1] a bare Ollama exclusion blocks the `:latest` spelling", () => {
  const psd = { excludedModels: ["llama3.2"] };
  assert.equal(excluded("ollama-local/llama3.2:latest", psd), true, "prefixed");
  assert.equal(excluded("llama3.2:latest", psd, "ollama-local"), true, "provider scope");
});

test("[P1] namespaced ids toggle `:latest`; explicit tags and non-Ollama ids never do", () => {
  const encoder = { excludedModels: ["team/encoder:latest"] };
  assert.equal(excluded("ollama-local/team/encoder", encoder), true, "namespaced prefix");
  assert.equal(
    excluded("team/encoder:latest", { excludedModels: ["team/encoder"] }, "ollama"),
    true
  );
  for (const rule of ["llama3.2", "llama3.2:latest"]) {
    const psd = { excludedModels: [rule] };
    assert.equal(excluded("llama3.2:8b", psd, "ollama-local"), false, `8b vs ${rule}`);
    assert.equal(excluded("ollama-local/llama3.2:8b", psd), false, `prefixed 8b vs ${rule}`);
  }
  const gpt = { excludedModels: ["gpt-4o:latest"] };
  assert.equal(excluded("gpt-4o", gpt, "openai"), false, "openai scope");
  assert.equal(excluded("openai/gpt-4o", gpt), false, "openai prefix");
  assert.equal(excluded("gpt-4o", gpt), false, "unscoped");
});

test("[P1] Ollama allowlists match either spelling; exclusions still override", () => {
  const psd = { allowedModels: ["llama3.2:latest"] };
  assert.equal(allowed("ollama-local/llama3.2", psd), true, "prefixed");
  assert.equal(allowed("llama3.2", psd, "ollama-local"), true, "provider scope");
  assert.equal(allowed("llama3.2", psd, "openai"), false, "control: non-Ollama scope");
  const both = { allowedModels: ["llama3.2"], excludedModels: ["llama3.2:latest"] };
  assert.equal(allowed("llama3.2", both, "ollama-local"), false, "exclusion wins");
  assert.equal(allowed("ollama-local/llama3.2", both), false, "exclusion wins (prefixed)");
});

test("[P1] hasEligibleConnectionForModel reads each connection's provider", () => {
  const psd = { excludedModels: ["llama3.2:latest"] };
  const ollama = [{ provider: "ollama-local", providerSpecificData: psd }];
  assert.equal(hasEligibleConnectionForModel(ollama, "llama3.2"), false);
  assert.equal(hasEligibleConnectionForModel([{ providerSpecificData: psd }], "llama3.2"), true);
  assert.equal(advertised("llama3.2", new Set(["llama3.2:latest"]), "ollama-local"), true);
  assert.equal(advertised("llama3.2", new Set(["llama3.2:latest"]), "openai"), false);
});
