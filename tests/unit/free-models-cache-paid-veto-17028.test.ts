import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Isolate storage before importing any application module (normalizers import DB helpers).
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-free-cache-veto-17028-"));
process.env.DATA_DIR = dataDir;

const { normalizeOpenAiLikeModelsResponse } =
  await import("../../src/app/api/providers/[id]/models/discovery/normalizers.ts");
const { normalizeDiscoveredModels } =
  await import("../../src/lib/providerModels/modelDiscovery.ts");
const { normalizeSyncedAvailableModels } = await import("../../src/lib/db/models/synced.ts");
const { isFreeModel, selectModelsForImport } = await import("../../src/shared/utils/freeModels.ts");

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("#17028 named-provider normalization preserves a paid veto without projecting secrets", () => {
  const [result] = normalizeOpenAiLikeModelsResponse(
    {
      data: [
        {
          id: "agnes-2.0-flash",
          pricing: { prompt: "1", completion: "2" },
          secret: "omit-fixture",
        },
      ],
    },
    "agnes"
  );
  assert.equal("secret" in result, false);
  assert.equal(isFreeModel("agnes", result), false);
  // Rows without paid evidence keep the minimal projection.
  const [plain] = normalizeOpenAiLikeModelsResponse({ data: [{ id: "agnes-2.5-flash" }] }, "agnes");
  assert.equal("pricing" in plain, false);
  assert.equal(isFreeModel("agnes", plain), true);
});

test("#17028 cached discovery retains a paid veto after raw pricing is projected away", () => {
  const rows = normalizeSyncedAvailableModels(
    normalizeDiscoveredModels(
      [
        { id: "agnes-2.0-flash", pricing: { input: 1, output: 0 } },
        { id: "agnes-2.5-flash", isFree: true, free: false },
      ],
      "agnes"
    )
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.isFree, false);
    assert.equal(isFreeModel("agnes", row), false);
  }
  assert.deepEqual(selectModelsForImport("agnes", rows, true), {
    models: [],
    freeFilterEmpty: true,
  });
});

test("#18320 compatible cached models retain the paid tier veto", () => {
  for (const provider of ["openai-compatible-fixture", "anthropic-compatible-fixture"]) {
    const raw = { id: "fixture:free", tier: " PAID ", pricing: { input: 0, output: 0 } };
    assert.deepEqual(selectModelsForImport(provider, [raw as never], true).models, []);
    const cached = normalizeSyncedAvailableModels(normalizeDiscoveredModels([raw], provider));
    assert.deepEqual(selectModelsForImport(provider, cached, true).models, []);
  }
});

test("#18320 compatible cached models keep payload free evidence", () => {
  const provider = "openai-compatible-fixture";
  const cached = normalizeSyncedAvailableModels(
    normalizeDiscoveredModels([{ id: "zero", pricing: { prompt: "0", completion: "0" } }], provider)
  );
  assert.equal(cached[0].isFree, true);
  assert.deepEqual(
    selectModelsForImport(provider, cached, true).models.map((m) => m.id),
    ["zero"]
  );
});

test("#18320 tier labels alone do not change ordinary-provider discovery contracts", () => {
  const rows = normalizeDiscoveredModels(
    [{ id: "fixture", tier: "paid", pricing: { input: 0, output: 0 } }],
    "openrouter"
  );
  assert.notEqual(rows[0].isFree, false);
});
