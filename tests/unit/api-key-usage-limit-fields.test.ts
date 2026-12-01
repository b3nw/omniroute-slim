import test from "node:test";
import assert from "node:assert/strict";
import {
  appendUsageLimitUpdates,
  hasUsageLimitUpdate,
  parseApiKeyUsageLimitFields,
  parseNullablePositiveNumber,
  parseUsageLimitEnabled,
} from "../../src/lib/db/apiKeyUsageLimitFields.ts";

test("parseUsageLimitEnabled accepts true, 1, and '1' only", () => {
  assert.equal(parseUsageLimitEnabled(true), true);
  assert.equal(parseUsageLimitEnabled(1), true);
  assert.equal(parseUsageLimitEnabled("1"), true);
  assert.equal(parseUsageLimitEnabled(false), false);
  assert.equal(parseUsageLimitEnabled(0), false);
  assert.equal(parseUsageLimitEnabled("true"), false);
  assert.equal(parseUsageLimitEnabled(null), false);
  assert.equal(parseUsageLimitEnabled(undefined), false);
});

test("parseNullablePositiveNumber parses finite positive numbers and drops zero/negative/blank", () => {
  assert.equal(parseNullablePositiveNumber(5), 5);
  assert.equal(parseNullablePositiveNumber("4.5"), 4.5);
  assert.equal(parseNullablePositiveNumber(0), null);
  assert.equal(parseNullablePositiveNumber(-3), null);
  assert.equal(parseNullablePositiveNumber(""), null);
  assert.equal(parseNullablePositiveNumber(Number.NaN), null);
  assert.equal(parseNullablePositiveNumber(null), null);
});

test("a row is read from snake_case columns, falling back to the camelCase alias", () => {
  assert.deepEqual(
    parseApiKeyUsageLimitFields({
      usage_limit_enabled: 1,
      daily_usage_limit_usd: "10",
      weekly_usage_limit_usd: 70,
      five_hour_usage_limit_usd: "4.5",
    }),
    {
      usageLimitEnabled: true,
      dailyUsageLimitUsd: 10,
      weeklyUsageLimitUsd: 70,
      fiveHourUsageLimitUsd: 4.5,
    }
  );
  assert.deepEqual(
    parseApiKeyUsageLimitFields({
      usageLimitEnabled: true,
      dailyUsageLimitUsd: 2,
      weeklyUsageLimitUsd: null,
      fiveHourUsageLimitUsd: 1,
    }),
    {
      usageLimitEnabled: true,
      dailyUsageLimitUsd: 2,
      weeklyUsageLimitUsd: null,
      fiveHourUsageLimitUsd: 1,
    }
  );
});

test("an update carries a usage-limit change when any of the four fields is defined", () => {
  assert.equal(hasUsageLimitUpdate({}), false);
  assert.equal(hasUsageLimitUpdate({ usageLimitEnabled: false }), true);
  assert.equal(hasUsageLimitUpdate({ dailyUsageLimitUsd: null }), true);
  assert.equal(hasUsageLimitUpdate({ weeklyUsageLimitUsd: 0 }), true);
  assert.equal(hasUsageLimitUpdate({ fiveHourUsageLimitUsd: null }), true);
});

test("an update appends one assignment and one parameter per field it carries", () => {
  const updates: string[] = [];
  const params: {
    usageLimitEnabled?: number;
    dailyUsageLimitUsd?: number | null;
    weeklyUsageLimitUsd?: number | null;
    fiveHourUsageLimitUsd?: number | null;
  } = {};
  appendUsageLimitUpdates(
    {
      usageLimitEnabled: true,
      dailyUsageLimitUsd: "7.5",
      weeklyUsageLimitUsd: -3,
      fiveHourUsageLimitUsd: 2,
    },
    updates,
    params
  );
  assert.deepEqual(updates, [
    "usage_limit_enabled = @usageLimitEnabled",
    "daily_usage_limit_usd = @dailyUsageLimitUsd",
    "weekly_usage_limit_usd = @weeklyUsageLimitUsd",
    "five_hour_usage_limit_usd = @fiveHourUsageLimitUsd",
  ]);
  assert.deepEqual(params, {
    usageLimitEnabled: 1,
    dailyUsageLimitUsd: 7.5,
    weeklyUsageLimitUsd: null,
    fiveHourUsageLimitUsd: 2,
  });
  appendUsageLimitUpdates({ usageLimitEnabled: 1 }, [], params);
  assert.equal(params.usageLimitEnabled, 0, "only the boolean true enables the limit");
});
