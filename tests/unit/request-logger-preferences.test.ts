import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LOG_FILTER_PREFERENCES,
  DEFAULT_REFRESH_INTERVAL_SEC,
  LOG_FILTER_PREFERENCES_STORAGE_KEY,
  MAX_REFRESH_INTERVAL_SEC,
  MIN_REFRESH_INTERVAL_SEC,
  REFRESH_INTERVAL_STORAGE_KEY,
  clampRefreshIntervalSec,
  readSavedLogFilterPreferences,
  readSavedRefreshIntervalSec,
  sanitizeLogFilterPreferences,
  writeSavedLogFilterPreferences,
  writeSavedRefreshIntervalSec,
} from "../../src/shared/components/requestLoggerPreferences.ts";

function createStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    values,
  };
}

test("clampRefreshIntervalSec keeps refresh intervals within supported bounds", () => {
  assert.equal(clampRefreshIntervalSec(Number.NaN), DEFAULT_REFRESH_INTERVAL_SEC);
  assert.equal(clampRefreshIntervalSec(0), MIN_REFRESH_INTERVAL_SEC);
  assert.equal(clampRefreshIntervalSec(17.4), 17);
  assert.equal(clampRefreshIntervalSec(999), MAX_REFRESH_INTERVAL_SEC);
});

test("readSavedRefreshIntervalSec reads and clamps persisted values", () => {
  const storage = createStorage({ [REFRESH_INTERVAL_STORAGE_KEY]: "17" });
  assert.equal(readSavedRefreshIntervalSec(storage), 17);

  storage.values.set(REFRESH_INTERVAL_STORAGE_KEY, "999");
  assert.equal(readSavedRefreshIntervalSec(storage), MAX_REFRESH_INTERVAL_SEC);

  storage.values.set(REFRESH_INTERVAL_STORAGE_KEY, "not-a-number");
  assert.equal(readSavedRefreshIntervalSec(storage), DEFAULT_REFRESH_INTERVAL_SEC);
});

test("writeSavedRefreshIntervalSec persists clamped values outside React state updaters", () => {
  const storage = createStorage();

  assert.equal(writeSavedRefreshIntervalSec(0, storage), true);
  assert.equal(storage.values.get(REFRESH_INTERVAL_STORAGE_KEY), String(MIN_REFRESH_INTERVAL_SEC));

  assert.equal(writeSavedRefreshIntervalSec(17, storage), true);
  assert.equal(storage.values.get(REFRESH_INTERVAL_STORAGE_KEY), "17");
});

test("refresh interval persistence degrades gracefully when storage is unavailable", () => {
  const throwingStorage = {
    getItem: () => {
      throw new Error("storage blocked");
    },
    setItem: () => {
      throw new Error("storage blocked");
    },
  };

  assert.equal(readSavedRefreshIntervalSec(null), DEFAULT_REFRESH_INTERVAL_SEC);
  assert.equal(readSavedRefreshIntervalSec(throwingStorage), DEFAULT_REFRESH_INTERVAL_SEC);
  assert.equal(writeSavedRefreshIntervalSec(17, null), false);
  assert.equal(writeSavedRefreshIntervalSec(17, throwingStorage), false);
});

// ── /dashboard/logs persistent visibility filters ─────────────────────────

test("log filter preferences default to hiding internal requests and no categories", () => {
  assert.deepEqual(DEFAULT_LOG_FILTER_PREFERENCES, { hideInternal: true, excludedCategories: [] });
  assert.equal(LOG_FILTER_PREFERENCES_STORAGE_KEY, "omniroute:logs:persistentFilters:v1");
  assert.notEqual(LOG_FILTER_PREFERENCES_STORAGE_KEY, REFRESH_INTERVAL_STORAGE_KEY);
  assert.deepEqual(readSavedLogFilterPreferences(createStorage()), DEFAULT_LOG_FILTER_PREFERENCES);
  assert.deepEqual(readSavedLogFilterPreferences(null), DEFAULT_LOG_FILTER_PREFERENCES);
});

test("log filter preferences round-trip through storage in canonical category order", () => {
  const storage = createStorage();
  assert.equal(
    writeSavedLogFilterPreferences(
      { hideInternal: false, excludedCategories: ["images", "embeddings"] },
      storage
    ),
    true
  );
  assert.deepEqual(JSON.parse(storage.values.get(LOG_FILTER_PREFERENCES_STORAGE_KEY) ?? ""), {
    hideInternal: false,
    excludedCategories: ["embeddings", "images"],
  });
  assert.deepEqual(readSavedLogFilterPreferences(storage), {
    hideInternal: false,
    excludedCategories: ["embeddings", "images"],
  });
});

test("corrupt or wrongly typed saved log filter preferences fall back to defaults", () => {
  for (const raw of ["{not json", "null", "[]", '"embeddings"', "42"]) {
    const storage = createStorage({ [LOG_FILTER_PREFERENCES_STORAGE_KEY]: raw });
    assert.deepEqual(readSavedLogFilterPreferences(storage), DEFAULT_LOG_FILTER_PREFERENCES, raw);
  }
  const wrongTypes = createStorage({
    [LOG_FILTER_PREFERENCES_STORAGE_KEY]: JSON.stringify({
      hideInternal: "false",
      excludedCategories: "embeddings",
    }),
  });
  assert.deepEqual(readSavedLogFilterPreferences(wrongTypes), DEFAULT_LOG_FILTER_PREFERENCES);
});

test("sanitizeLogFilterPreferences strips unknown categories and duplicates", () => {
  assert.deepEqual(
    sanitizeLogFilterPreferences({
      hideInternal: false,
      excludedCategories: ["Embeddings", "bogus", "rerank", "rerank", 3, "__proto__"],
      extra: "ignored",
    }),
    { hideInternal: false, excludedCategories: ["embeddings", "rerank"] }
  );
  const sanitized = sanitizeLogFilterPreferences(undefined);
  assert.deepEqual(sanitized, DEFAULT_LOG_FILTER_PREFERENCES);
  sanitized.excludedCategories.push("chat");
  assert.deepEqual(DEFAULT_LOG_FILTER_PREFERENCES.excludedCategories, [], "defaults not shared");
});

test("log filter persistence degrades gracefully when storage throws", () => {
  const throwingStorage = {
    getItem: () => {
      throw new Error("storage blocked");
    },
    setItem: () => {
      throw new Error("storage blocked");
    },
  };
  assert.deepEqual(readSavedLogFilterPreferences(throwingStorage), DEFAULT_LOG_FILTER_PREFERENCES);
  assert.equal(writeSavedLogFilterPreferences(DEFAULT_LOG_FILTER_PREFERENCES, null), false);
  assert.equal(
    writeSavedLogFilterPreferences(DEFAULT_LOG_FILTER_PREFERENCES, throwingStorage),
    false
  );
});
