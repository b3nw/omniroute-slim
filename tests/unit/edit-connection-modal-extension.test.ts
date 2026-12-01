/**
 * EditConnectionModal extension hook: providers registered in
 * src/extensions/editConnectionFields get their providerSpecificData inputs
 * loaded, rendered, and saved without provider-specific code in the modal.
 *
 * Run: node --import tsx/esm --test tests/unit/edit-connection-modal-extension.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  privateEditConnectionFields,
  type EditConnectionFieldsExtension,
} from "@/extensions/editConnectionFields";
import {
  applyEditConnectionFieldValues,
  getEditConnectionFields,
  getInitialEditConnectionFieldValues,
} from "@/app/(dashboard)/dashboard/providers/[id]/components/modals/connectionExtensionFields";
import { sanitizeProviderSpecificDataForResponse } from "@/lib/providers/requestDefaults";

const here = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER = "custom-ext-provider";

const mockExtension: EditConnectionFieldsExtension = {
  fields: [
    {
      key: "clientId",
      fallbackKeys: ["oauthClientId"],
      labelKey: "oauthClientIdLabel",
      labelFallback: "OAuth Client ID",
      placeholderFallback: "client-id",
    },
    {
      key: "clientSecret",
      labelKey: "oauthClientSecretLabel",
      labelFallback: "OAuth Client Secret",
      secret: true,
    },
  ],
};

/** Registers the synthetic extension provider for the duration of `fn`. */
function withMockExtension(fn: () => void, extension = mockExtension): void {
  privateEditConnectionFields[PROVIDER] = extension;
  try {
    fn();
  } finally {
    delete privateEditConnectionFields[PROVIDER];
  }
}

test("unregistered providers get no edit-connection fields", () => {
  assert.equal(typeof privateEditConnectionFields, "object");
  assert.deepEqual(getEditConnectionFields(PROVIDER, "oauth"), []);
  assert.deepEqual(getEditConnectionFields(undefined, "oauth"), []);
  assert.deepEqual(getInitialEditConnectionFieldValues(PROVIDER, "oauth", { clientId: "x" }), {});
});

test("edit-connection fields resolve by own provider key only", () => {
  withMockExtension(() => {
    assert.deepEqual(getEditConnectionFields(PROVIDER, "oauth"), mockExtension.fields);
    assert.deepEqual(getEditConnectionFields("openai", "oauth"), []);
    assert.deepEqual(getEditConnectionFields("constructor", "oauth"), []);
    assert.deepEqual(getEditConnectionFields("toString", "oauth"), []);
  });
});

test("existing non-secret metadata loads; secrets never pre-fill", () => {
  withMockExtension(() => {
    // GET /api/providers/[id] strips secrets before the modal ever sees them.
    const stored = { clientId: "123-abc.example", clientSecret: "stored-secret" };
    const fromApi = sanitizeProviderSpecificDataForResponse(stored);
    assert.equal(fromApi?.clientSecret, undefined);

    assert.deepEqual(getInitialEditConnectionFieldValues(PROVIDER, "oauth", fromApi), {
      clientId: "123-abc.example",
      clientSecret: "",
    });
    // Even unsanitized data never pre-fills a secret input.
    assert.equal(getInitialEditConnectionFieldValues(PROVIDER, "oauth", stored).clientSecret, "");
    // Fallback keys are consulted when the primary key is absent.
    assert.deepEqual(
      getInitialEditConnectionFieldValues(PROVIDER, "oauth", { oauthClientId: "legacy" }),
      { clientId: "legacy", clientSecret: "" }
    );
    assert.deepEqual(getInitialEditConnectionFieldValues(PROVIDER, "oauth", undefined), {
      clientId: "",
      clientSecret: "",
    });
  });
});

test("a replacement secret is included in the providerSpecificData update", () => {
  withMockExtension(() => {
    const update: Record<string, unknown> = { tag: "" };
    applyEditConnectionFieldValues(
      PROVIDER,
      "oauth",
      { clientId: "  new-id  ", clientSecret: "  new-secret  " },
      update
    );
    assert.deepEqual(update, { tag: "", clientId: "new-id", clientSecret: "new-secret" });
  });
});

test("a blank secret is omitted so the PUT merge keeps the stored secret", () => {
  withMockExtension(() => {
    const existing = { clientId: "old-id", clientSecret: "stored-secret", tag: "a" };
    const fromApi = sanitizeProviderSpecificDataForResponse(existing) ?? {};

    for (const blank of ["", "   "]) {
      // The modal starts its update from the (sanitized) connection data.
      const update: Record<string, unknown> = { ...fromApi, clientSecret: "" };
      applyEditConnectionFieldValues(
        PROVIDER,
        "oauth",
        { clientId: "", clientSecret: blank },
        update
      );
      assert.equal(Object.hasOwn(update, "clientSecret"), false);
      assert.equal(update.clientId, "old-id");

      // Mirrors PUT /api/providers/[id]: { ...existing, ...incoming }.
      const merged = { ...existing, ...update };
      assert.equal(merged.clientSecret, "stored-secret");
      assert.equal(sanitizeProviderSpecificDataForResponse(merged)?.clientSecret, undefined);
    }
  });
});

test("unregistered providers leave the update untouched", () => {
  const update: Record<string, unknown> = { clientSecret: "x" };
  applyEditConnectionFieldValues("openai", "oauth", { clientSecret: "" }, update);
  assert.deepEqual(update, { clientSecret: "x" });
});

test("an apikey connection ignores oauth-scoped extension fields", () => {
  const scoped: EditConnectionFieldsExtension = {
    fields: [
      { ...mockExtension.fields[0], authTypes: ["oauth"] },
      { ...mockExtension.fields[1], authTypes: ["oauth"] },
      { key: "region", labelKey: "regionLabel", labelFallback: "Region" },
    ],
  };
  const fieldKeys = (authType: string | undefined) =>
    getEditConnectionFields(PROVIDER, authType).map((field) => field.key);
  withMockExtension(() => {
    // Unscoped fields apply to every auth type; oauth-scoped ones only to oauth.
    assert.deepEqual(fieldKeys("apikey"), ["region"]);
    assert.deepEqual(fieldKeys("oauth"), ["clientId", "clientSecret", "region"]);
    assert.deepEqual(fieldKeys(undefined), ["region"]);

    // Neither loaded nor written for an apikey connection: a stored secret survives.
    const stored = { clientId: "stored-id", clientSecret: "stored-secret", region: "eu" };
    assert.deepEqual(getInitialEditConnectionFieldValues(PROVIDER, "apikey", stored), {
      region: "eu",
    });
    const update: Record<string, unknown> = { clientSecret: "stored-secret" };
    applyEditConnectionFieldValues(
      PROVIDER,
      "apikey",
      { clientId: "new-id", clientSecret: "", region: "us" },
      update
    );
    assert.deepEqual(update, { clientSecret: "stored-secret", region: "us" });
  }, scoped);
});

test("EditConnectionModal wires the hook with no provider-specific credential code", () => {
  const modalSource = fs.readFileSync(
    path.join(
      here,
      "../../src/app/(dashboard)/dashboard/providers/[id]/components/modals/EditConnectionModal.tsx"
    ),
    "utf8"
  );
  assert.match(
    modalSource,
    /getInitialEditConnectionFieldValues\(\s*effectiveProvider,\s*connection\.authType,/
  );
  assert.match(modalSource, /applyEditConnectionFieldValues\(\s*provider,\s*connectionAuthType,/);
  assert.match(
    modalSource,
    /<ExtensionConnectionFields\s+provider=\{provider\}\s+authType=\{connectionAuthType\}/
  );
  assert.doesNotMatch(modalSource, /oauthClientSecret|oauthClientId/);
});
