import test from "node:test";
import assert from "node:assert/strict";

test("remoteAuthLinks capability helper gates only codex and claude", async () => {
  const mod = await import("../../src/shared/constants/remoteAuthLinks.ts");
  assert.ok(mod.REMOTE_LINK_CAPABLE_PROVIDERS instanceof Set);
  assert.deepEqual([...mod.REMOTE_LINK_CAPABLE_PROVIDERS].sort(), ["claude", "codex"]);

  assert.equal(mod.supportsRemoteAuthLink("codex"), true);
  assert.equal(mod.supportsRemoteAuthLink("claude"), true);
  assert.equal(mod.supportsRemoteAuthLink("gemini-cli"), false);
  assert.equal(mod.supportsRemoteAuthLink("antigravity"), false);
  assert.equal(mod.supportsRemoteAuthLink("openai"), false);
  assert.equal(mod.supportsRemoteAuthLink(""), false);
  assert.equal(mod.supportsRemoteAuthLink(null), false);
  assert.equal(mod.supportsRemoteAuthLink(undefined), false);
});

test("parseRemoteOAuthCallbackInput parses CODE#STATE, full callback URLs, bare codes, and rejects invalid inputs", async () => {
  const { parseRemoteOAuthCallbackInput } =
    await import("../../src/lib/oauth/remoteCallbackInput.ts");

  assert.deepEqual(parseRemoteOAuthCallbackInput("auth_code_123#state_abc"), {
    code: "auth_code_123",
    state: "state_abc",
  });

  assert.deepEqual(parseRemoteOAuthCallbackInput("  auth_code_123#state_abc  \n"), {
    code: "auth_code_123",
    state: "state_abc",
  });

  assert.deepEqual(
    parseRemoteOAuthCallbackInput(
      "https://platform.claude.com/oauth/code/callback?code=url_code_99&state=url_state_88"
    ),
    {
      code: "url_code_99",
      state: "url_state_88",
    }
  );

  // URL with code in query and state in hash fragment
  assert.deepEqual(
    parseRemoteOAuthCallbackInput(
      "https://platform.claude.com/oauth/code/callback?code=url_code_99#hash_state_77"
    ),
    {
      code: "url_code_99",
      state: "hash_state_77",
    }
  );

  // Conflicting query state and fragment state must be rejected
  assert.equal(
    parseRemoteOAuthCallbackInput(
      "https://platform.claude.com/oauth/code/callback?code=url_code_99&state=s1#s2"
    ),
    null
  );

  // Bare code without state
  assert.deepEqual(parseRemoteOAuthCallbackInput("bare_code_only"), {
    code: "bare_code_only",
  });

  // Invalid / empty inputs
  assert.equal(parseRemoteOAuthCallbackInput(""), null);
  assert.equal(parseRemoteOAuthCallbackInput("   "), null);
  assert.equal(parseRemoteOAuthCallbackInput("#state_only"), null);
  assert.equal(
    parseRemoteOAuthCallbackInput("https://platform.claude.com/oauth/code/callback?state=no_code"),
    null
  );
});

test("oauthPublicLinkSchema and oauthRemoteCodeCompleteSchema validate payloads", async () => {
  const { oauthPublicLinkSchema, oauthRemoteCodeCompleteSchema } =
    await import("../../src/shared/validation/schemas.ts");

  assert.ok(oauthPublicLinkSchema, "oauthPublicLinkSchema must be exported");
  assert.ok(oauthRemoteCodeCompleteSchema, "oauthRemoteCodeCompleteSchema must be exported");

  assert.equal(oauthPublicLinkSchema.safeParse({}).success, true);
  assert.equal(oauthPublicLinkSchema.safeParse({ connectionId: "conn-1" }).success, true);
  assert.equal(oauthPublicLinkSchema.safeParse({ connectionId: "" }).success, false);
  assert.equal(oauthPublicLinkSchema.safeParse({ connectionId: 123 }).success, false);

  assert.equal(oauthRemoteCodeCompleteSchema.safeParse({ code: "abc#xyz" }).success, true);
  assert.equal(
    oauthRemoteCodeCompleteSchema.safeParse({ code: "abc", state: "xyz" }).success,
    true
  );
  assert.equal(oauthRemoteCodeCompleteSchema.safeParse({}).success, false);
  assert.equal(oauthRemoteCodeCompleteSchema.safeParse({ code: "   " }).success, false);
});
