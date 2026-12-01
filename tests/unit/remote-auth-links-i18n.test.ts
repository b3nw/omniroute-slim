import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const messagesDir = path.join(here, "../../src/i18n/messages");
const LOCALES = ["en", "de", "es", "fr", "ja", "pt-BR", "zh-CN"] as const;

const REQUIRED_PROVIDER_KEYS = [
  "remoteAuthLinkButton",
  "remoteAuthLinkModalTitle",
  "remoteAuthLinkModalDescription",
  "remoteAuthLinkGenerating",
  "remoteAuthLinkWaiting",
  "remoteAuthLinkCreateFailed",
  "remoteAuthLinkNetworkError",
  "remoteAuthLinkConnected",
  "remoteAuthLinkExpired",
];

const REQUIRED_AUTH_KEYS = [
  "connectClaudeTitle",
  "claudeConnectDescription",
  "validatingRemoteLink",
  "remoteLinkInvalidOrExpired",
  "remoteLinkValidationError",
  "claudeRemoteInstructions",
  "openClaudeLogin",
  "claudePasteCodeLabel",
  "claudePasteCodePlaceholder",
  "claudeSubmitCode",
  "claudeInvalidCallbackInput",
  "claudeSaveConnectionError",
  "claudeConnected",
  "claudeConnectionRegistered",
  "unsupportedRemoteLinkTitle",
  "unsupportedRemoteLinkDescription",
];

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
}

test("all 7 Tier-1 locales define complete remote auth link translations with matching placeholders", () => {
  const en = JSON.parse(fs.readFileSync(path.join(messagesDir, "en.json"), "utf8"));

  for (const locale of LOCALES) {
    const data = JSON.parse(fs.readFileSync(path.join(messagesDir, `${locale}.json`), "utf8"));

    for (const key of REQUIRED_PROVIDER_KEYS) {
      const value = data?.providers?.[key];
      assert.equal(
        typeof value,
        "string",
        `${locale}.json missing providers.${key}`
      );
      assert.ok(value.trim().length > 0, `${locale}.json providers.${key} must not be empty`);
      assert.equal(
        value.startsWith("__MISSING__:"),
        false,
        `${locale}.json providers.${key} must not be a __MISSING__ placeholder`
      );
      assert.deepEqual(
        extractPlaceholders(value),
        extractPlaceholders(en.providers[key]),
        `${locale}.json providers.${key} placeholder mismatch vs en.json`
      );
    }

    for (const key of REQUIRED_AUTH_KEYS) {
      const value = data?.auth?.[key];
      assert.equal(typeof value, "string", `${locale}.json missing auth.${key}`);
      assert.ok(value.trim().length > 0, `${locale}.json auth.${key} must not be empty`);
      assert.equal(
        value.startsWith("__MISSING__:"),
        false,
        `${locale}.json auth.${key} must not be a __MISSING__ placeholder`
      );
      assert.deepEqual(
        extractPlaceholders(value),
        extractPlaceholders(en.auth[key]),
        `${locale}.json auth.${key} placeholder mismatch vs en.json`
      );
    }
  }
});
