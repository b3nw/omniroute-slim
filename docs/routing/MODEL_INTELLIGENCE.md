---
title: "Model Intelligence"
version: 3.8.52
lastUpdated: 2026-11-30
---

# Model Intelligence — How It Works

> Summary of the `model_intelligence` system: sources, storage, and consumption.

## 1. Sources

| Source            | Written by                                            | Module                            |
| ----------------- | ----------------------------------------------------- | --------------------------------- |
| `user_override`   | Operator API (`POST /api/intelligence/overrides`)     | `src/lib/db/modelIntelligence.ts` |
| `arena_elo`       | Read-only in Slim (the Arena ELO sync was removed)    | `src/lib/db/modelIntelligence.ts` |
| `models_dev_tier` | `https://models.dev/api.json` (via capabilities sync) | `src/lib/db/modelIntelligence.ts` |

Leftover `arena_elo` rows from an earlier install still resolve until their `expires_at` passes.

## 2. models_dev_tier rebuild

`models_dev_tier` rows are rebuilt automatically at the end of every successful capabilities save in `syncModelsDev()` (`src/lib/modelsDevSync.ts`). Errors are swallowed with `console.warn`, so a rebuild failure never rolls back the capabilities save.

### Transform — Tier to Task-Fit

`buildModelsDevTierEntries()` reads aggregated `model_capabilities` (capability-maximal booleans + max `limit_context` across providers for the same model id), derives a tier via `deriveTierFromCapabilities()`, then maps tier → score via `TIER_TASK_FITNESS`:

| Tier       | Confidence | Scores (coding/review/planning/analysis/debugging/documentation/default) |
| ---------- | ---------- | ------------------------------------------------------------------------ |
| `premium`  | `high`     | 0.92/0.93/0.94/0.95/0.90/0.88/0.85                                       |
| `standard` | `medium`   | 0.85/0.84/0.85/0.85/0.82/0.85/0.78                                       |
| `fast`     | `low`      | 0.78/0.72/0.70/0.72/0.75/0.80/0.72                                       |
| `budget`   | `low`      | 0.65/0.60/0.55/0.58/0.60/0.70/0.55                                       |

The table lives in `open-sse/services/autoCombo/tierFitness.ts` and is shared by the live resolver (`taskFitness.ts`) and the persisted rebuild, so the two cannot drift.

`eloRaw = null`, `expiresAt = null` (never expires — rebuilt on the next capabilities sync). The rebuild upserts and prunes in one transaction, so models that left the catalog lose their rows.

Lifecycle veto: ids the vendor has retired (`isVendorRetiredId()`, backed by `config/quality/model-lifecycle.json`) are excluded.

Every rebuild bumps the model-intelligence write generation (`src/lib/db/modelIntelligenceGeneration.ts`), and the auto-combo fitness resolver drops its cached lookups when the generation moves.

## 3. User Overrides (user_override)

`user_override` entries are written via `POST /api/intelligence/overrides`:

```json
{ "model": "gpt-4o", "category": "coding", "score": 0.95 }
```

- `score` must be within `[0, 1]`.
- Canonical `category` values: `coding | review | planning | analysis | debugging | documentation | default`.
- Routing/intent aliases are also accepted and canonicalized before storage via `resolveIntelligenceCategory()` (`open-sse/services/autoCombo/tierFitness.ts`):
  - `code` → `coding`
  - `reasoning`, `math` → `analysis`
  - `creative`, `simple`, `medium`, `general` → `default`
- `model` and `category` are trimmed and lowercased before storage (`entry.category` in the response returns the canonical stored key).
- `expiresAt = null` (never expires until explicitly deleted).
- `DELETE /api/intelligence/overrides?model=gpt-4o&category=coding` removes the entry idempotently (`model`/`category` may also come from a JSON body; aliases are canonicalized the same way, and unrecognized categories return `400`). The response reports `deleted: false` when nothing existed.
- Both routes require management authentication and invalidate the in-memory fitness cache.

## 4. Storage — DB Table

Migration `097_model_intelligence.sql`:

```sql
CREATE TABLE model_intelligence (
  model TEXT NOT NULL,
  source TEXT NOT NULL,       -- arena_elo | models_dev_tier | user_override
  category TEXT NOT NULL,     -- coding | review | planning | analysis | debugging | documentation | default
  score REAL NOT NULL,        -- [0..1]
  elo_raw INTEGER,            -- original ELO if arena_elo
  confidence TEXT,            -- high | medium | low
  synced_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT,            -- NULL = never expires
  PRIMARY KEY (model, source, category)
) WITHOUT ROWID;
```

Domain module: `src/lib/db/modelIntelligence.ts`.

| Function                                    | Role                                             | Production caller                        |
| ------------------------------------------- | ------------------------------------------------ | ---------------------------------------- |
| `buildModelsDevTierEntries(caps?)`          | Derive tier rows from capabilities               | `rebuildModelsDevTierIntelligence()`     |
| `applyModelsDevTierRefresh(entries)`        | Atomic upsert+prune for the tier source          | `rebuildModelsDevTierIntelligence()`     |
| `rebuildModelsDevTierIntelligence()`        | Full tier rebuild (read caps → derive → persist) | `modelsDevSync.ts`                       |
| `getIntelligenceSourcesHealth()`            | Per-source count/lastSync/oldestExpiresAt        | none yet (ops/tests)                     |
| `getLatestSyncedAt(source)`                 | Most recent write timestamp for a source         | none yet (ops/tests)                     |
| `setUserFitnessOverrideEntry`               | Write user_override                              | `POST /api/intelligence/overrides`       |
| `deleteUserFitnessOverrideEntry`            | Delete user_override                             | `DELETE /api/intelligence/overrides`     |
| `listModelIntelligence({source, category})` | List/filter                                      | `freeProviderRankings.ts`                |
| `getModelIntelligenceBySource`              | Single-source lookup                             | `taskFitness.ts::queryModelIntelligence` |

## 5. Consumption

### Free Provider Rankings

`src/lib/freeProviderRankings.ts` joins registry models with intelligence rows via `findMatchingIntelligence()` (exact id, version-suffix strip, then prefix match). Exposed at `GET /api/free-provider-rankings`. See `docs/guides/FREE_PROVIDER_RANKINGS.md`.

### Auto-Combo Task Fitness (Routing)

`open-sse/services/autoCombo/taskFitness.ts::getTaskFitnessWithSource(model, taskType)`

Before querying DB or static tables, `taskType` is canonicalized via `normalizeTaskCategory()` (`open-sse/services/autoCombo/tierFitness.ts`) — the same mapper used by standard auto-combo (`autoStrategy.ts`), intent-inferred selection (`engine.ts`), and smart pipeline routing (`pipelineRouter.ts`). Intent-classified traffic (`code`, `reasoning`/`math`, `creative`/`simple`/`medium`, `general`) resolves to `coding`, `analysis`, and `default`, while explicit callers (e.g. `selectProvider`, `scoreAutoTargets`, `RulesStrategy`, scoring inspector) can also target `review`, `planning`, `debugging`, and `documentation`.

Resolution chain per request (highest priority first):

1. `user_override` DB hit
2. `arena_elo` DB hit
3. Inherited retry of 1-2 via `resolveScoresAs()` base id (`:inherited`)
4. `models_dev_tier` DB hit (populated on capabilities sync), falling back to a live derivation from `model_capabilities`
5. Static `FITNESS_TABLE` (small, versioned ids only)
6. Wildcard boosts (`coder`, `code`, `fast`, `thinking`) over a 0.5 baseline

Retired ids (via `model-lifecycle.json`) veto layers 1-4 and return neutral 0.5.

## 6. Provider Binding — Model-Keyed, Not Provider-Keyed

`model_intelligence.model` is a **bare model name** (`claude-opus-4-6`), not `provider/model`. Matching is by model id, so the same score applies regardless of which provider serves that model.

## 7. Related Files

- `src/lib/db/modelIntelligence.ts` — table CRUD + tier rebuild + health
- `src/lib/db/modelIntelligenceGeneration.ts` — write generation for cache invalidation
- `src/lib/db/migrations/097_model_intelligence.sql` — schema
- `src/lib/modelsDevSync.ts` — models.dev capabilities (tier rebuild wiring)
- `open-sse/services/autoCombo/taskFitness.ts` — routing fitness chain
- `open-sse/services/autoCombo/tierFitness.ts` — shared tier → fitness table
- `open-sse/services/autoCombo/scoresAs.ts` — variant → base resolution
- `src/app/api/intelligence/overrides/route.ts` — POST/DELETE user_override entries
- `src/lib/freeProviderRankings.ts` — rankings join + matching
