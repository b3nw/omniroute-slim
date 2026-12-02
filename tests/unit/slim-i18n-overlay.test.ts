import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  deepMergeOverlay as requestDeepMergeOverlay,
  loadMessages,
} from "../../src/i18n/request.ts";
// @ts-expect-error — plain .mjs script without TypeScript declarations.
import { deepMergeOverlay as cliDeepMergeOverlay } from "../../scripts/i18n/apply-slim-messages.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const SLIM_DIR = path.join(ROOT, "src", "i18n", "slim-messages");
const TIER1_LOCALES = ["en", "de", "es", "fr", "ja", "pt-BR", "zh-CN"] as const;
const PLACEHOLDER_PREFIX = "__MISSING__:";

function collectMissingSentinels(node: unknown, prefix: string, out: string[]): void {
  if (node === null || typeof node !== "object") {
    if (typeof node === "string" && node.startsWith(PLACEHOLDER_PREFIX)) {
      out.push(prefix);
    }
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectMissingSentinels(item, `${prefix}[${index}]`, out));
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    collectMissingSentinels(value, prefix ? `${prefix}.${key}` : key, out);
  }
}

test("apply-slim-messages.mjs --check passes across all 7 Tier-1 locales", () => {
  const output = execFileSync(
    process.execPath,
    [path.join(ROOT, "scripts/i18n/apply-slim-messages.mjs"), "--check"],
    { cwd: ROOT, encoding: "utf8" }
  );
  assert.match(output, /OK — all 7 Tier-1 catalogs match slim-messages overlays/);
});

test("no __MISSING__: sentinel exists on any key in src/i18n/slim-messages/*.json", () => {
  const files = fs
    .readdirSync(SLIM_DIR)
    .filter((file) => file.endsWith(".json"))
    .sort();
  assert.deepEqual(
    files,
    [...TIER1_LOCALES].sort().map((locale) => `${locale}.json`),
    "expected exactly the 7 Tier-1 slim-messages JSON files"
  );

  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(SLIM_DIR, file), "utf8")) as unknown;
    const found: string[] = [];
    collectMissingSentinels(parsed, "", found);
    assert.deepEqual(found, [], `${file} must not contain __MISSING__: sentinels`);
  }
});

test("deepMergeOverlay overwrites base leaves with overlay and blocks prototype pollution", () => {
  for (const mergeFn of [requestDeepMergeOverlay, cliDeepMergeOverlay]) {
    const base = {
      providers: {
        codexExternalLinkModalDescription: "15 minutes",
        kept: "base-kept",
      },
    };
    const overlay = JSON.parse(
      '{"providers":{"codexExternalLinkModalDescription":"24 hours"},"__proto__":{"polluted":"yes"},"nested":{"constructor":{"x":1},"prototype":{"y":2},"ok":"yes"}}'
    ) as Record<string, unknown>;

    const merged = mergeFn(base, overlay) as Record<string, unknown>;
    const providers = merged.providers as Record<string, unknown>;
    const nested = merged.nested as Record<string, unknown>;

    assert.equal(providers.codexExternalLinkModalDescription, "24 hours");
    assert.equal(providers.kept, "base-kept");
    assert.equal(nested.ok, "yes");
    assert.equal(Object.prototype.hasOwnProperty.call(nested, "constructor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(nested, "prototype"), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    // Input base object must not be mutated.
    assert.equal(base.providers.codexExternalLinkModalDescription, "15 minutes");
  }
});

test("src/i18n/request.ts runtime loadMessages applies slim-messages overrides for en and non-en locales", async () => {
  const enCatalog = (await loadMessages("en")) as Record<string, Record<string, unknown>>;
  const enSlim = JSON.parse(fs.readFileSync(path.join(SLIM_DIR, "en.json"), "utf8")) as Record<
    string,
    Record<string, unknown>
  >;

  assert.equal(
    enCatalog.providers.codexExternalLinkModalDescription,
    enSlim.providers.codexExternalLinkModalDescription
  );
  assert.match(String(enCatalog.providers.codexExternalLinkModalDescription), /24 hours/);
  assert.equal(enCatalog.providers.remoteAuthLinkButton, enSlim.providers.remoteAuthLinkButton);
  assert.equal(
    enCatalog.usageLimits.apiKeyUsdQuotaDescription,
    enSlim.usageLimits.apiKeyUsdQuotaDescription
  );

  for (const locale of ["de", "zh-CN"] as const) {
    const catalog = (await loadMessages(locale)) as Record<string, Record<string, unknown>>;
    const slim = JSON.parse(
      fs.readFileSync(path.join(SLIM_DIR, `${locale}.json`), "utf8")
    ) as Record<string, Record<string, unknown>>;

    assert.equal(
      catalog.providers.codexExternalLinkModalDescription,
      slim.providers.codexExternalLinkModalDescription,
      `${locale} must apply slim-messages codexExternalLinkModalDescription override`
    );
    assert.equal(
      catalog.providers.remoteAuthLinkButton,
      slim.providers.remoteAuthLinkButton,
      `${locale} must apply slim-messages remoteAuthLinkButton`
    );
    assert.equal(
      catalog.usageLimits.usdUsageQuotaDescription,
      slim.usageLimits.usdUsageQuotaDescription,
      `${locale} must apply slim-messages usdUsageQuotaDescription override`
    );
    // Slim-only EN leaf absent in non-EN overlay falls back to EN overlay value.
    assert.equal(
      catalog.settings.codexFastTierTierUltrafast,
      enSlim.settings.codexFastTierTierUltrafast,
      `${locale} must fall back to EN slim overlay for settings.codexFastTierTierUltrafast`
    );
  }
});
