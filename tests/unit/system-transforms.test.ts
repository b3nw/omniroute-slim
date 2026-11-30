import test from "node:test";
import assert from "node:assert/strict";

const {
  applySystemTransformPipeline,
  applyTransformPipeline,
  setSystemTransformsConfig,
  resetSystemTransformsConfig,
  getSystemTransformsConfig,
  DEFAULT_SYSTEM_TRANSFORMS_CONFIG,
  DEFAULT_CLAUDE_PIPELINE,
  DEFAULT_CC_BRIDGE_PROVIDER_PIPELINE,
  DEFAULT_GEMINI_CLI_PIPELINE,
  DEFAULT_OBFUSCATE_WORDS,
  OPENWEBUI_PARAGRAPH_ANCHORS,
  OPENWEBUI_IDENTITY_PREFIXES,
  PI_PARAGRAPH_ANCHORS,
  AMP_PARAGRAPH_ANCHORS,
  AMP_TEXT_REPLACEMENTS,
  AMP_REGEX_REPLACEMENTS,
  AMP_STRICT_PARAGRAPH_ANCHORS,
  PROVIDER_CLAUDE,
  PROVIDER_CC_BRIDGE,
  PROVIDER_GEMINI_CLI,
  GEMINI_CLI_SYSTEM_PREAMBLE,
} = await import("../../open-sse/services/systemTransforms.ts");
const { updateSettingsSchema } = await import("../../src/shared/validation/settingsSchemas.ts");

const ZWJ = "\u200d";

// ────────────────────────────────────────────────────────────────────────────
// Defaults
// ────────────────────────────────────────────────────────────────────────────

test("defaults: PROVIDER_CLAUDE, PROVIDER_CC_BRIDGE, and PROVIDER_GEMINI_CLI keys are present", () => {
  assert.equal(PROVIDER_CLAUDE, "claude");
  assert.equal(PROVIDER_CC_BRIDGE, "anthropic-compatible-cc");
  assert.equal(PROVIDER_GEMINI_CLI, "gemini-cli");
  assert.ok(DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers[PROVIDER_CLAUDE]);
  assert.ok(DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers[PROVIDER_CC_BRIDGE]);
  assert.ok(DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers[PROVIDER_GEMINI_CLI]);
  assert.equal(DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers[PROVIDER_GEMINI_CLI].enabled, true);
  assert.deepEqual(
    DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers[PROVIDER_GEMINI_CLI].pipeline,
    DEFAULT_GEMINI_CLI_PIPELINE
  );
});

test("defaults: claude pipeline omits inject_billing_header", () => {
  const kinds = DEFAULT_CLAUDE_PIPELINE.map((op: { kind: string }) => op.kind);
  assert.ok(!kinds.includes("inject_billing_header"));
  // It does include obfuscate_words and paragraph drops.
  assert.ok(kinds.includes("obfuscate_words"));
  assert.ok(kinds.includes("drop_paragraph_if_contains"));
});

test("defaults: CC bridge provider pipeline keeps inject_billing_header", () => {
  const kinds = DEFAULT_CC_BRIDGE_PROVIDER_PIPELINE.map((op: { kind: string }) => op.kind);
  assert.ok(kinds.includes("inject_billing_header"));
  assert.ok(kinds.includes("prepend_system_block"));
  // And layers Open WebUI obfuscation on top.
  assert.ok(kinds.includes("obfuscate_words"));
});

test("defaults: obfuscate_words list includes legacy + OpenWebUI words", () => {
  assert.ok(DEFAULT_OBFUSCATE_WORDS.includes("opencode"));
  assert.ok(DEFAULT_OBFUSCATE_WORDS.includes("cline"));
  assert.ok(DEFAULT_OBFUSCATE_WORDS.includes("openwebui"));
  assert.ok(DEFAULT_OBFUSCATE_WORDS.includes("open-webui"));
});

test("defaults: OpenWebUI anchors include canonical URLs", () => {
  assert.ok(OPENWEBUI_PARAGRAPH_ANCHORS.includes("github.com/open-webui/open-webui"));
  assert.ok(OPENWEBUI_PARAGRAPH_ANCHORS.includes("openwebui.com"));
  assert.ok(OPENWEBUI_IDENTITY_PREFIXES.includes("You are Open WebUI"));
});

test("defaults: Pi anchors include package documentation paths", () => {
  assert.ok(PI_PARAGRAPH_ANCHORS.includes("@earendil-works/pi-coding-agent"));
});

test("defaults: Amp anchors reach the claude and gemini-cli pipelines", () => {
  assert.ok(AMP_PARAGRAPH_ANCHORS.includes("For questions about Amp itself"));
  assert.ok(AMP_PARAGRAPH_ANCHORS.includes("Amp Thread URL:"));
  assert.equal(AMP_TEXT_REPLACEMENTS[0].match, "You are Amp, an autonomous coding agent");
  assert.equal(AMP_TEXT_REPLACEMENTS[0].replacement, "You are an autonomous coding agent");
  assert.ok(
    AMP_TEXT_REPLACEMENTS.some(
      (r: { match: string }) => r.match === "https://ampcode.com/docs/orbs"
    ),
    "vendor URLs are neutralised"
  );

  assert.equal(AMP_REGEX_REPLACEMENTS.length, 3);

  // The strict anchors stay out of the defaults: each one carries capability.
  assert.deepEqual(AMP_STRICT_PARAGRAPH_ANCHORS, ["Sandbox portal URLs:"]);
  for (const pipeline of [DEFAULT_CLAUDE_PIPELINE, DEFAULT_GEMINI_CLI_PIPELINE]) {
    const drop = pipeline.find(
      (op: { kind: string }) => op.kind === "drop_paragraph_if_contains"
    ) as { needles: string[] };
    for (const needle of AMP_STRICT_PARAGRAPH_ANCHORS) {
      assert.ok(!drop.needles.includes(needle), needle + " must stay opt-in");
    }
  }

  for (const pipeline of [DEFAULT_CLAUDE_PIPELINE, DEFAULT_GEMINI_CLI_PIPELINE]) {
    const drop = pipeline.find(
      (op: { kind: string }) => op.kind === "drop_paragraph_if_contains"
    ) as { needles: string[] };
    assert.ok(drop.needles.includes("For questions about Amp itself"));
    const replacements = pipeline
      .filter((op: { kind: string }) => op.kind === "replace_text")
      .map((op: { match: string }) => op.match);
    assert.ok(replacements.includes("You are Amp, an autonomous coding agent"));
    const regexOps = pipeline.filter((op: { kind: string }) => op.kind === "replace_regex");
    assert.equal(regexOps.length, AMP_REGEX_REPLACEMENTS.length);
  }
});

test("Amp prompt: drops harness plumbing paragraphs and keeps the instructions", () => {
  const ampPrompt = [
    "You are Amp, an autonomous coding agent. You and the user share one workspace. Deliver the full outcome they ask for with a senior engineer's judgment.",
    "For questions about Amp itself, see https://ampcode.com/docs; about Amp plugins, see https://ampcode.com/docs/plugin-api; about orbs, which are Amp's sandboxed execution environments, see https://ampcode.com/docs/orbs.",
    "When a required system tool is missing, check https://ampcode.com/docs/orbs for orb-specific setup guidance. Commit project setup to `.agents/setup`.",
    "Amp Thread URL: https://ampcode.com/threads/T-01a227eb-1995-77fb-8b0c-be3445249a0e",
    "For Amp's own tool connection failures, do not assume the tool did not run. The outcome may be unknown and the tool may still execute. Wait for executor connectivity to stabilize, then inspect the relevant state before deciding whether to retry. Never blindly retry non-idempotent tools. Explain the connection issue to the user without repeating the internal error message.",
    "- You are running inside a secure E2B sandbox.\n- Run dev servers and other long-lived services with `amp orb service start <name> --command '<command>'` so they survive Amp CLI updates and orb pause/resume.\n- Do NOT rely on `nohup`, `setsid`, `&`, or tmux to keep servers alive: every process started from the Amp CLI shares its service cgroup and is killed when the Amp CLI updates or restarts.\n- Prefer `amp orb services ensure` when `.amp/services.yaml` declares the repository's services.\n- Use tmux session `dev` for interactive background work you will attach to.\n- Save visual artifacts under `.amp/in/artifacts/`.",
    "Verification is part of every code change, even when the user does not ask for it.",
    "The Terminal tab on ampcode.com connects to the orb's persistent tmux session.",
    "In user-facing responses, never write a bare commit SHA for a commit pushed to a github.com remote or an Amp project remote (`https://ampcode.com/@<namespace>/<project>`); link it to the commit page, for example [`abc1234`](https://github.com/org/repo/commit/abc1234). Link a commit that is not pushed yet with `amp-changes:commit/<sha>` instead, which opens it in the Changes pane, for example [`abc1234`](amp-changes:commit/abc1234). Amp plugin and skill repositories (`/git/@<namespace>/-/...`) have no commit pages, so write their SHAs as plain code.",
  ].join("\n\n");
  const body = {
    system: [{ type: "text", text: ampPrompt }],
    messages: [{ role: "user", content: "keep ampcode.com/docs in this user text" }],
  };

  applyTransformPipeline(body, DEFAULT_CLAUDE_PIPELINE);

  const text = (body.system[0] as { text: string }).text;
  assert.ok(!text.includes("For questions about Amp itself"), "Amp doc pointers are dropped");
  assert.ok(
    text.includes("check the orb setup docs for orb-specific setup guidance"),
    "the orb missing-tool paragraph keeps its instruction"
  );
  assert.ok(!text.includes("Amp Thread URL:"), "Amp thread URL line is dropped");
  assert.ok(!text.includes("The Terminal tab on ampcode.com"), "orb terminal plumbing is dropped");
  assert.ok(!text.includes("You are Amp,"), "Amp identity is rewritten");
  assert.ok(text.includes("You are an autonomous coding agent."));
  assert.ok(
    text.includes("Deliver the full outcome they ask for"),
    "Amp's core instructions survive the identity rewrite"
  );
  assert.ok(
    text.includes(
      "When one of your own tools fails to connect, do not assume the tool did not run."
    ),
    "the tool-connection rule survives with neutral wording"
  );
  assert.ok(
    text.includes("Never blindly retry non-idempotent tools."),
    "the tool-connection rule keeps its guidance"
  );
  assert.ok(
    text.includes("so they survive CLI updates and orb pause/resume"),
    "the orb service rule survives with neutral wording"
  );
  assert.ok(
    text.includes("started from the CLI shares its service cgroup"),
    "the service-cgroup warning survives with neutral wording"
  );
  assert.ok(!text.includes("Amp CLI"), "no Amp CLI wording is left");
  assert.ok(
    text.includes("`amp orb services ensure`") &&
      text.includes("tmux session `dev`") &&
      text.includes("`.amp/in/artifacts/`"),
    "the orb command names, tmux session and artifact path stay verbatim"
  );
  assert.ok(
    text.includes("Verification is part of every code change"),
    "unrelated behavioral paragraphs are untouched"
  );
  assert.ok(
    text.includes(
      "never write a bare commit SHA for a commit pushed to a github.com remote; link it to the commit page"
    ),
    "the generic commit-link rule survives"
  );
  assert.ok(!text.includes("amp-changes:commit/"), "Amp link scheme is removed in place");
  assert.ok(!text.includes("ampcode.com/@<namespace>"), "Amp project remote clause is removed");
  assert.ok(!text.includes("/git/@<namespace>"), "Amp plugin repository clause is removed");
  // Amp anchors are system-prompt only: user text keeps its own words.
  assert.equal(
    (body.messages[0] as { content: string }).content,
    "keep ampcode.com/docs in this user text"
  );
});

// ────────────────────────────────────────────────────────────────────────────
// obfuscate_words op
// ────────────────────────────────────────────────────────────────────────────

test("obfuscate_words inserts ZWJ in system text blocks", () => {
  const body = {
    system: [{ type: "text", text: "Built on opencode framework." }],
    messages: [{ role: "user", content: "hi" }],
  };
  applyTransformPipeline(body, [
    { kind: "obfuscate_words", words: ["opencode"], targets: ["system"] },
  ]);
  const text = (body.system[0] as { text: string }).text;
  assert.ok(text.includes(`o${ZWJ}pencode`));
  assert.ok(!text.includes(" opencode ") || text.includes(`o${ZWJ}pencode`));
});

test("obfuscate_words handles string system field", () => {
  const body = {
    system: "I work with opencode daily.",
    messages: [{ role: "user", content: "hi" }],
  };
  applyTransformPipeline(body, [{ kind: "obfuscate_words", words: ["opencode"] }]);
  assert.ok((body.system as string).includes(`o${ZWJ}pencode`));
});

test("obfuscate_words respects targets — messages only", () => {
  const body = {
    system: [{ type: "text", text: "opencode is here" }],
    messages: [{ role: "user", content: "opencode rocks" }],
    tools: [{ description: "opencode tool" }],
  };
  applyTransformPipeline(body, [
    { kind: "obfuscate_words", words: ["opencode"], targets: ["messages"] },
  ]);
  // System untouched
  assert.equal((body.system[0] as { text: string }).text, "opencode is here");
  // Messages obfuscated
  assert.ok((body.messages[0].content as string).includes(`o${ZWJ}pencode`));
  // Tools untouched
  assert.equal((body.tools[0] as { description: string }).description, "opencode tool");
});

test("obfuscate_words walks tool descriptions (description + function.description)", () => {
  const body = {
    system: [],
    messages: [{ role: "user", content: "hi" }],
    tools: [{ description: "uses opencode" }, { function: { description: "uses open-webui" } }],
  };
  applyTransformPipeline(body, [
    { kind: "obfuscate_words", words: ["opencode", "open-webui"], targets: ["tools"] },
  ]);
  assert.ok((body.tools[0] as { description: string }).description.includes(`o${ZWJ}pencode`));
  assert.ok(
    (body.tools[1] as { function: { description: string } }).function.description.includes(
      `o${ZWJ}pen-webui`
    )
  );
});

test("obfuscate_words is case-insensitive and applies to all targets by default", () => {
  const body = {
    system: [{ type: "text", text: "OpenCode is great" }],
    messages: [{ role: "user", content: "I love OPENCODE" }],
  };
  applyTransformPipeline(body, [{ kind: "obfuscate_words", words: ["opencode"] }]);
  const sys = (body.system[0] as { text: string }).text;
  const msg = body.messages[0].content as string;
  assert.ok(sys.includes(`O${ZWJ}penCode`));
  assert.ok(msg.includes(`O${ZWJ}PENCODE`));
});

test("obfuscate_words with empty list is a no-op", () => {
  const body = {
    system: [{ type: "text", text: "opencode" }],
    messages: [{ role: "user", content: "hi" }],
  };
  applyTransformPipeline(body, [{ kind: "obfuscate_words", words: [] }]);
  assert.equal((body.system[0] as { text: string }).text, "opencode");
});

test("obfuscate_words preserves a message turn with signed thinking", () => {
  const body = {
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private", signature: "signed-by-anthropic" },
          { type: "text", text: "opencode remains unchanged" },
        ],
      },
    ],
  };
  applyTransformPipeline(body, [{ kind: "obfuscate_words", words: ["opencode"] }]);
  assert.equal(
    (body.messages[0].content[1] as { text: string }).text,
    "opencode remains unchanged"
  );
});

// ────────────────────────────────────────────────────────────────────────────
// Pipeline ordering: drop paragraph then obfuscate what survives
// ────────────────────────────────────────────────────────────────────────────

test("pipeline ordering: drop_paragraph_if_contains runs before obfuscate_words", () => {
  const body = {
    system: [
      {
        type: "text",
        text: "See github.com/open-webui/open-webui\n\nI use openwebui for chat.\n\nAlso try opencode.",
      },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  applyTransformPipeline(body, [
    {
      kind: "drop_paragraph_if_contains",
      needles: ["github.com/open-webui/open-webui"],
    },
    { kind: "obfuscate_words", words: ["openwebui", "opencode"], targets: ["system"] },
  ]);
  const out = (body.system[0] as { text: string }).text;
  assert.ok(!out.includes("github.com/open-webui/open-webui"));
  assert.ok(out.includes(`o${ZWJ}penwebui`));
  assert.ok(out.includes(`o${ZWJ}pencode`));
});

// ────────────────────────────────────────────────────────────────────────────
// Per-provider routing
// ────────────────────────────────────────────────────────────────────────────

test("applySystemTransformPipeline: provider not configured → no-op", () => {
  const body = {
    system: [{ type: "text", text: "opencode" }],
    messages: [{ role: "user", content: "hi" }],
  };
  const before = JSON.stringify(body);
  const result = applySystemTransformPipeline("gemini", body, {
    providers: { gemini: { enabled: false, pipeline: [] } },
  });
  assert.equal(result.appliedOpKinds.length, 0);
  assert.equal(JSON.stringify(body), before);
});

test("applySystemTransformPipeline: claude provider runs its default pipeline", () => {
  // Two paragraphs: first contains the OpenWebUI anchor (drop target),
  // second contains a survivable opencode reference (ZWJ target).
  const body = {
    system: [
      {
        type: "text",
        text: "See docs at github.com/open-webui/open-webui\n\nI am opencode helper.",
      },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  // Enable the claude provider explicitly for this test (default is opt-in/disabled).
  const cfg = {
    providers: {
      ...DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers,
      [PROVIDER_CLAUDE]: {
        enabled: true,
        pipeline: DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers[PROVIDER_CLAUDE].pipeline,
      },
    },
  };
  const result = applySystemTransformPipeline(PROVIDER_CLAUDE, body, cfg);
  const blocks = body.system as Array<{ text: string }>;
  assert.ok(blocks.length >= 1);
  const out = blocks[0].text;
  // Open WebUI anchor paragraph dropped
  assert.ok(!out.includes("github.com/open-webui/open-webui"));
  // ZWJ inserted on opencode
  assert.ok(out.includes(`o${ZWJ}pencode`));
  // No billing header injected (native does that)
  assert.ok(!result.appliedOpKinds.includes("inject_billing_header"));
});

test("applySystemTransformPipeline: claude provider drops Pi documentation paragraph", () => {
  const body = {
    system: [
      {
        type: "text",
        text: [
          "You are an expert coding assistant operating inside pi, a coding agent harness.",
          "Guidelines:\n- Be concise.",
          "Pi documentation (read only when the user asks about pi itself):\n- Main documentation: /Users/test/.nvm/versions/node/v24.11.1/lib/node_modules/@earendil-works/pi-coding-agent/README.md",
        ].join("\n\n"),
      },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  const result = applySystemTransformPipeline(PROVIDER_CLAUDE, body);
  const out = (body.system as Array<{ text: string }>)[0].text;
  assert.ok(result.appliedOpKinds.includes("drop_paragraph_if_contains"));
  assert.ok(out.includes("expert coding assistant operating inside pi"));
  assert.ok(out.includes("Guidelines:"));
  assert.ok(!out.includes("@earendil-works/pi-coding-agent"));
  assert.ok(!out.includes("Pi documentation"));
});

test("applySystemTransformPipeline: anthropic-compatible-cc-* falls back to PROVIDER_CC_BRIDGE config", () => {
  const body = {
    system: [{ type: "text", text: "I am OpenCode\n\nThird-party agent" }],
    messages: [{ role: "user", content: "hello world" }],
  };
  const result = applySystemTransformPipeline(
    "anthropic-compatible-cc-claude-opus-4-7",
    body,
    DEFAULT_SYSTEM_TRANSFORMS_CONFIG
  );
  // Full CC bridge pipeline ran → billing header injected at [0]
  assert.ok(result.appliedOpKinds.includes("inject_billing_header"));
  const blocks = body.system as Array<{ text: string }>;
  assert.ok(blocks[0].text.startsWith("x-anthropic-billing-header:"));
});

test("applySystemTransformPipeline: gemini-cli and gemini_cli scrub 3rd-party prompts and prepend Gemini CLI preamble", () => {
  for (const providerId of ["gemini-cli", "gemini_cli"]) {
    const body = {
      system: [
        {
          type: "text",
          text: [
            "You are Hermes Agent, an intelligent AI assistant created by Nous Research.",
            "You are OpenCode, an interactive CLI tool.",
            "See documentation at https://hermes-agent.nousresearch.com/docs and github.com/anomalyco/opencode.",
            "Here is some useful information about the environment you are running in:",
            "Always write clean TypeScript.",
          ].join("\n\n"),
        },
      ],
      messages: [{ role: "user", content: "hi" }],
    };

    const result = applySystemTransformPipeline(
      providerId,
      body,
      DEFAULT_SYSTEM_TRANSFORMS_CONFIG
    );
    assert.ok(result.appliedOpKinds.includes("drop_paragraph_if_contains"));
    assert.ok(result.appliedOpKinds.includes("drop_paragraph_if_starts_with"));
    assert.ok(result.appliedOpKinds.includes("replace_text"));
    assert.ok(result.appliedOpKinds.includes("prepend_system_block"));

    const blocks = body.system as Array<{ text: string }>;
    assert.equal(blocks[0].text, GEMINI_CLI_SYSTEM_PREAMBLE);
    const combined = blocks.map((b) => b.text).join("\n\n");
    assert.ok(!combined.includes("You are Hermes Agent"));
    assert.ok(!combined.includes("You are OpenCode"));
    assert.ok(!combined.includes("hermes-agent.nousresearch.com"));
    assert.ok(!combined.includes("github.com/anomalyco/opencode"));
    assert.ok(combined.includes("Environment context you are running in:"));
    assert.ok(combined.includes("Always write clean TypeScript."));
  }
});

test("applySystemTransformPipeline: gemini-cli does not double-prepend if 'You are Gemini CLI' is already present", () => {
  const existingPreamble =
    "You are Gemini CLI, an interactive CLI agent specializing in software engineering tasks. Custom mode.";
  const body = {
    system: [{ type: "text", text: `${existingPreamble}\n\nFollow repository rules.` }],
    messages: [{ role: "user", content: "hi" }],
  };
  applySystemTransformPipeline("gemini-cli", body, DEFAULT_SYSTEM_TRANSFORMS_CONFIG);
  const blocks = body.system as Array<{ text: string }>;
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text, `${existingPreamble}\n\nFollow repository rules.`);
});

test("applySystemTransformPipeline: OpenAI-style body with role: 'system' message updates body.messages without adding top-level body.system", () => {
  const body: Record<string, unknown> = {
    messages: [
      {
        role: "system",
        content: [
          "You are OpenCode, an interactive CLI agent.",
          { type: "text", text: "Always use strict types." },
        ],
      },
      { role: "user", content: "hi" },
    ],
  };
  applySystemTransformPipeline("gemini-cli", body, DEFAULT_SYSTEM_TRANSFORMS_CONFIG);
  assert.equal(body.system, undefined);
  const msgs = body.messages as Array<{ role: string; content: string }>;
  assert.equal(msgs[0].role, "system");
  assert.ok(msgs[0].content.startsWith(GEMINI_CLI_SYSTEM_PREAMBLE));
  assert.ok(!msgs[0].content.includes("You are OpenCode"));
  assert.ok(msgs[0].content.includes("Always use strict types."));
});

test("applyTransformPipeline: messages-only body with no initial system message or no surviving system message never leaks top-level body.system", () => {
  // 1. No initial system message + prepend_system_block → inserts system message at index 0
  const noSysBody: Record<string, unknown> = {
    messages: [{ role: "user", content: "hi" }],
  };
  applyTransformPipeline(noSysBody, [
    { kind: "prepend_system_block", text: GEMINI_CLI_SYSTEM_PREAMBLE },
  ]);
  assert.equal(noSysBody.system, undefined);
  assert.deepEqual(noSysBody.messages, [
    { role: "system", content: GEMINI_CLI_SYSTEM_PREAMBLE },
    { role: "user", content: "hi" },
  ]);

  // 2. Initial system message completely dropped → removed from messages, body.system stays undefined
  const droppedSysBody: Record<string, unknown> = {
    messages: [
      { role: "system", content: "DROP_ME" },
      { role: "user", content: "hi" },
    ],
  };
  applyTransformPipeline(droppedSysBody, [
    { kind: "drop_block_if_contains", needles: ["DROP_ME"] },
    { kind: "obfuscate_words", words: ["unused"] },
    { kind: "drop_paragraph_if_contains", needles: ["other"] },
  ]);
  assert.equal(droppedSysBody.system, undefined);
  assert.deepEqual(droppedSysBody.messages, [{ role: "user", content: "hi" }]);
});

test("applyTransformPipeline: preserves system block boundaries across base-op -> obfuscate_words -> drop_block_if_contains on messages-only body", () => {
  const body: Record<string, unknown> = {
    messages: [
      { role: "system", content: "KEEP" },
      { role: "user", content: "hello opencode" },
    ],
  };
  applyTransformPipeline(body, [
    { kind: "prepend_system_block", text: "DROP_PREPENDED" },
    { kind: "obfuscate_words", words: ["opencode"], targets: ["messages"] },
    { kind: "drop_block_if_contains", needles: ["DROP_PREPENDED"] },
  ]);
  assert.equal(body.system, undefined);
  const msgs = body.messages as Array<{ role: string; content: string }>;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "system");
  assert.equal(msgs[0].content, "KEEP");
  assert.ok(msgs[1].content.includes(`o${ZWJ}pencode`));

  // Also verify DEFAULT_CC_BRIDGE_PROVIDER_PIPELINE running twice on messages-only body preserves project instruction
  const ccBody: Record<string, unknown> = {
    messages: [
      { role: "system", content: "KEEP_PROJECT_INSTRUCTION" },
      { role: "user", content: "hello" },
    ],
  };
  applySystemTransformPipeline(PROVIDER_CC_BRIDGE, ccBody, DEFAULT_SYSTEM_TRANSFORMS_CONFIG);
  applySystemTransformPipeline(PROVIDER_CC_BRIDGE, ccBody, DEFAULT_SYSTEM_TRANSFORMS_CONFIG);
  assert.equal(ccBody.system, undefined);
  const ccMsgs = ccBody.messages as Array<{ role: string; content: string }>;
  assert.equal(ccMsgs[0].role, "system");
  assert.ok(ccMsgs[0].content.includes("KEEP_PROJECT_INSTRUCTION"));
});

test("applyTransformPipeline: obfuscate_words with targets=['messages'] obfuscates messages-only role='system' content without double-obfuscating when targets=['system','messages']", () => {
  const messagesOnlyTargetBody: Record<string, unknown> = {
    messages: [
      { role: "system", content: "opencode system instruction" },
      { role: "user", content: "opencode user text" },
    ],
  };
  applyTransformPipeline(messagesOnlyTargetBody, [
    { kind: "obfuscate_words", words: ["opencode"], targets: ["messages"] },
  ]);
  assert.equal(messagesOnlyTargetBody.system, undefined);
  const msgs1 = messagesOnlyTargetBody.messages as Array<{ role: string; content: string }>;
  assert.equal(msgs1[0].content, `o${ZWJ}pencode system instruction`);
  assert.equal(msgs1[1].content, `o${ZWJ}pencode user text`);

  const bothTargetsBody: Record<string, unknown> = {
    messages: [
      { role: "system", content: "opencode system instruction" },
      { role: "user", content: "opencode user text" },
    ],
  };
  applyTransformPipeline(bothTargetsBody, [
    { kind: "obfuscate_words", words: ["opencode"], targets: ["system", "messages"] },
  ]);
  assert.equal(bothTargetsBody.system, undefined);
  const msgs2 = bothTargetsBody.messages as Array<{ role: string; content: string }>;
  assert.equal(msgs2[0].content, `o${ZWJ}pencode system instruction`);
  assert.equal(msgs2[1].content, `o${ZWJ}pencode user text`);
});

test("updateSettingsSchema preserves skipIfContains on prepend_system_block round-trip", () => {
  const parsed = updateSettingsSchema.parse({
    systemTransforms: DEFAULT_SYSTEM_TRANSFORMS_CONFIG,
  });
  const geminiPipeline = parsed.systemTransforms?.providers["gemini-cli"]?.pipeline || [];
  const prependOp = geminiPipeline.find(
    (op: { kind: string }) => op.kind === "prepend_system_block"
  ) as { kind: string; text: string; skipIfContains?: string } | undefined;
  assert.ok(prependOp);
  assert.equal(prependOp.skipIfContains, "You are Gemini CLI");
});

test("setSystemTransformsConfig deterministically prefers canonical gemini-cli over gemini_cli alias regardless of key order", () => {
  const canonicalEntry = {
    enabled: true,
    pipeline: [{ kind: "prepend_system_block", text: "canonical-gemini-cli" }],
  };
  const aliasEntry = {
    enabled: false,
    pipeline: [{ kind: "prepend_system_block", text: "alias-gemini-cli" }],
  };

  setSystemTransformsConfig({
    providers: {
      "gemini-cli": canonicalEntry,
      gemini_cli: aliasEntry,
    },
  });
  assert.equal(getSystemTransformsConfig().providers[PROVIDER_GEMINI_CLI].enabled, true);
  assert.equal(
    (getSystemTransformsConfig().providers[PROVIDER_GEMINI_CLI].pipeline[0] as { text: string })
      .text,
    "canonical-gemini-cli"
  );

  setSystemTransformsConfig({
    providers: {
      gemini_cli: aliasEntry,
      "gemini-cli": canonicalEntry,
    },
  });
  assert.equal(getSystemTransformsConfig().providers[PROVIDER_GEMINI_CLI].enabled, true);
  assert.equal(
    (getSystemTransformsConfig().providers[PROVIDER_GEMINI_CLI].pipeline[0] as { text: string })
      .text,
    "canonical-gemini-cli"
  );
  resetSystemTransformsConfig();
});

// ────────────────────────────────────────────────────────────────────────────
// OpenWebUI fixture — the headline bug from issue #2260 comment 4459544580
// ────────────────────────────────────────────────────────────────────────────

test("OpenWebUI fixture: claude provider drops anchor + obfuscates 'openwebui' word", () => {
  const body = {
    system: [
      {
        type: "text",
        text: "You are Open WebUI assistant.\n\nDocumentation at github.com/open-webui/open-webui.\n\nThis agent uses openwebui to render messages.",
      },
    ],
    messages: [{ role: "user", content: "Tell me about open-webui" }],
  };
  // Enable the claude provider explicitly for this test (default is opt-in/disabled).
  const cfg = {
    providers: {
      ...DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers,
      [PROVIDER_CLAUDE]: {
        enabled: true,
        pipeline: DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers[PROVIDER_CLAUDE].pipeline,
      },
    },
  };
  applySystemTransformPipeline(PROVIDER_CLAUDE, body, cfg);
  const sysText = (body.system[0] as { text: string }).text;
  // "You are Open WebUI" identity paragraph dropped
  assert.ok(!sysText.includes("You are Open WebUI assistant"));
  // github.com/open-webui/open-webui anchor paragraph dropped
  assert.ok(!sysText.includes("github.com/open-webui/open-webui"));
  // remaining word "openwebui" ZWJ-obfuscated
  assert.ok(sysText.includes(`o${ZWJ}penwebui`));
  // Messages also obfuscated by default targets
  assert.ok((body.messages[0].content as string).includes(`o${ZWJ}pen-webui`));
});

// ────────────────────────────────────────────────────────────────────────────
// Disabled provider → pass-through
// ────────────────────────────────────────────────────────────────────────────

test("provider with enabled=false is a pass-through (opt-in posture)", () => {
  const body = {
    system: [{ type: "text", text: "opencode here" }],
    messages: [{ role: "user", content: "hi" }],
  };
  const before = JSON.stringify(body);
  const result = applySystemTransformPipeline(PROVIDER_CLAUDE, body, {
    providers: {
      [PROVIDER_CLAUDE]: { enabled: false, pipeline: DEFAULT_CLAUDE_PIPELINE },
    },
  });
  assert.equal(result.appliedOpKinds.length, 0);
  assert.equal(JSON.stringify(body), before);
});

// ────────────────────────────────────────────────────────────────────────────
// Legacy migration shim
// ────────────────────────────────────────────────────────────────────────────

test("setSystemTransformsConfig migrates legacy { enabled, pipeline } into providers[CC_BRIDGE]", () => {
  setSystemTransformsConfig({
    enabled: true,
    pipeline: [
      {
        kind: "replace_text",
        match: "legacy-key-marker",
        replacement: "rewritten",
        allOccurrences: true,
      },
    ],
  });
  const cfg = getSystemTransformsConfig();
  const cc = cfg.providers[PROVIDER_CC_BRIDGE];
  assert.ok(cc);
  assert.equal(cc.enabled, true);
  // The custom pipeline is now under the CC bridge provider
  const hasMarker = cc.pipeline.some(
    (op: { kind: string; match?: string }) =>
      op.kind === "replace_text" && op.match === "legacy-key-marker"
  );
  assert.ok(hasMarker);
  // Other providers still come from defaults (claude pipeline preserved)
  assert.ok(cfg.providers[PROVIDER_CLAUDE]);
  resetSystemTransformsConfig();
});

test("setSystemTransformsConfig accepts per-provider shape and merges defaults for unset providers", () => {
  setSystemTransformsConfig({
    providers: {
      gemini: {
        enabled: true,
        pipeline: [{ kind: "obfuscate_words", words: ["gemini"] }],
      },
    },
  });
  const cfg = getSystemTransformsConfig();
  assert.ok(cfg.providers.gemini);
  assert.equal(cfg.providers.gemini.enabled, true);
  // Defaults still present for unset providers (no regression for claude/cc).
  assert.ok(cfg.providers[PROVIDER_CLAUDE]);
  assert.ok(cfg.providers[PROVIDER_CC_BRIDGE]);
  resetSystemTransformsConfig();
});

test("setSystemTransformsConfig(null) resets to defaults", () => {
  setSystemTransformsConfig({
    providers: { custom: { enabled: true, pipeline: [] } },
  });
  setSystemTransformsConfig(null);
  const cfg = getSystemTransformsConfig();
  // Defaults restored — `custom` key dropped.
  assert.ok(!cfg.providers.custom);
  assert.ok(cfg.providers[PROVIDER_CLAUDE]);
  assert.ok(cfg.providers[PROVIDER_CC_BRIDGE]);
  resetSystemTransformsConfig();
});

// ────────────────────────────────────────────────────────────────────────────
// Idempotency
// ────────────────────────────────────────────────────────────────────────────

test("idempotency: obfuscate_words running twice does not double-ZWJ", () => {
  const body = {
    system: [{ type: "text", text: "opencode here" }],
    messages: [{ role: "user", content: "hi" }],
  };
  applyTransformPipeline(body, [
    { kind: "obfuscate_words", words: ["opencode"], targets: ["system"] },
  ]);
  const once = (body.system[0] as { text: string }).text;
  applyTransformPipeline(body, [
    { kind: "obfuscate_words", words: ["opencode"], targets: ["system"] },
  ]);
  const twice = (body.system[0] as { text: string }).text;
  // Second pass cannot find "opencode" — the ZWJ broke it — so no further change.
  assert.equal(once, twice);
});

test("idempotency: full claude pipeline running twice does not duplicate blocks", () => {
  const body = {
    system: [
      {
        type: "text",
        text: "You are Open WebUI helper.\n\nopenwebui is the platform.",
      },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  applySystemTransformPipeline(PROVIDER_CLAUDE, body, DEFAULT_SYSTEM_TRANSFORMS_CONFIG);
  const onceLen = (body.system as Array<unknown>).length;
  applySystemTransformPipeline(PROVIDER_CLAUDE, body, DEFAULT_SYSTEM_TRANSFORMS_CONFIG);
  const twiceLen = (body.system as Array<unknown>).length;
  assert.equal(onceLen, twiceLen);
});

// ────────────────────────────────────────────────────────────────────────────
// UI ↔ server defaults parity
// ────────────────────────────────────────────────────────────────────────────
//
// The Settings UI keeps a hand-maintained mirror of DEFAULT_SYSTEM_TRANSFORMS_CONFIG
// in src/app/(dashboard)/dashboard/settings/components/RoutingTab.tsx so it can
// render + reset to defaults without a server roundtrip. The snapshot below is
// the contract between server and UI — if it drifts, both must be updated in
// the same commit.

const UI_DEFAULTS_SNAPSHOT = {
  "providers": {
    "claude": {
      "enabled": true,
      "pipeline": [
        {
          "kind": "drop_paragraph_if_contains",
          "needles": [
            "github.com/anomalyco/opencode",
            "opencode.ai/docs",
            "github.com/cline/cline",
            "github.com/getcursor/cursor",
            "continue.dev",
            "github.com/open-webui/open-webui",
            "openwebui.com",
            "docs.openwebui.com",
            "@earendil-works/pi-coding-agent",
            "/.pi/",
            "Pi documentation (read only when the user asks about pi itself",
            "For questions about Amp itself",
            "Amp Thread URL:",
            "When referencing an Amp thread in a user-facing response",
            "amp.create_github_subscription",
            "The Terminal tab on ampcode.com",
            "hermes-agent.nousresearch.com",
            "github.com/NousResearch/hermes-agent"
          ]
        },
        {
          "kind": "drop_paragraph_if_starts_with",
          "prefixes": [
            "You are OpenCode",
            "You are Open WebUI",
            "You are Hermes Agent"
          ]
        },
        {
          "kind": "replace_text",
          "match": "if OpenCode honestly",
          "replacement": "if the assistant honestly",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Here is some useful information about the environment you are running in:",
          "replacement": "Environment context you are running in:",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "You are Amp, an autonomous coding agent",
          "replacement": "You are an autonomous coding agent",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": " Commits made by Amp carry an `Amp-Thread-ID` trailer; call read_thread on that thread and ask how the work was produced, including commands, fixtures, scripts, and post-processing, then reuse that method unless the user asks for a different one.",
          "replacement": "",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Use manage_amp to manage Amp settings, projects, and other account configuration.",
          "replacement": "",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "For Amp's own tool connection failures",
          "replacement": "When one of your own tools fails to connect",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "A thread is a persistent Amp conversation",
          "replacement": "A thread is a persistent conversation",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows up to two as buttons",
          "replacement": "The client shows up to two as buttons",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp removes the block from the message it shows",
          "replacement": "The client removes the block from the message it shows",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows buttons that ship or push the work",
          "replacement": "The client shows buttons that ship or push the work",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows the label as a button that copies the block",
          "replacement": "The client shows the label as a button that copies the block",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "which Amp uploads when you send the reply",
          "replacement": "which the client uploads when you send the reply",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows their name and notifies them",
          "replacement": "The client shows their name and notifies them",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "survive Amp CLI updates and orb pause/resume",
          "replacement": "survive CLI updates and orb pause/resume",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "started from the Amp CLI shares its service cgroup and is killed when the Amp CLI updates or restarts",
          "replacement": "started from the CLI shares its service cgroup and is killed when the CLI updates or restarts",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "killed when the Amp CLI updates or restarts",
          "replacement": "killed when the CLI updates or restarts",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "In Amp this sandbox is called an orb",
          "replacement": "This sandbox is called an orb",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "This orb uses Amp's built-in E2B provider",
          "replacement": "This orb uses a built-in E2B provider",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "show the Amp sign-in page",
          "replacement": "show the sign-in page",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "get Amp\u2019s review widget injected",
          "replacement": "get a review widget injected",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "the user connected GitLab in Amp",
          "replacement": "the user connected GitLab in the client",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "https://ampcode.com/docs/orbs",
          "replacement": "the orb setup docs",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "https://example.onamp.dev",
          "replacement": "https://example.portal.test",
          "allOccurrences": true
        },
        {
          "kind": "replace_regex",
          "pattern": " or an Amp project remote \\(`https://ampcode\\.com/@<namespace>/<project>`\\)",
          "replacement": ""
        },
        {
          "kind": "replace_regex",
          "pattern": " Link a commit that is not pushed yet with `amp-changes:commit/<sha>` instead, which opens it in the Changes pane, for example \\[`abc1234`\\]\\(amp-changes:commit/abc1234\\)\\.",
          "replacement": ""
        },
        {
          "kind": "replace_regex",
          "pattern": " Amp plugin and skill repositories \\(`/git/@<namespace>/-/\\.\\.\\.`\\) have no commit pages, so write their SHAs as plain code\\.",
          "replacement": ""
        },
        {
          "kind": "obfuscate_words",
          "words": [
            "opencode",
            "open-code",
            "cline",
            "roo-cline",
            "roo_cline",
            "cursor",
            "windsurf",
            "aider",
            "continue.dev",
            "copilot",
            "avante",
            "codecompanion",
            "openwebui",
            "open-webui"
          ],
          "targets": [
            "system",
            "messages",
            "tools"
          ]
        }
      ]
    },
    "anthropic-compatible-cc": {
      "enabled": true,
      "pipeline": [
        {
          "kind": "drop_paragraph_if_contains",
          "needles": [
            "github.com/open-webui/open-webui",
            "openwebui.com",
            "docs.openwebui.com"
          ]
        },
        {
          "kind": "drop_paragraph_if_starts_with",
          "prefixes": [
            "You are Open WebUI"
          ]
        },
        {
          "kind": "obfuscate_words",
          "words": [
            "openwebui",
            "open-webui"
          ],
          "targets": [
            "system",
            "messages",
            "tools"
          ]
        },
        {
          "kind": "drop_paragraph_if_contains",
          "needles": [
            "github.com/anomalyco/opencode",
            "opencode.ai/docs",
            "github.com/cline/cline",
            "github.com/getcursor/cursor",
            "continue.dev"
          ]
        },
        {
          "kind": "drop_paragraph_if_starts_with",
          "prefixes": [
            "You are OpenCode"
          ]
        },
        {
          "kind": "replace_text",
          "match": "if OpenCode honestly",
          "replacement": "if the assistant honestly",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Here is some useful information about the environment you are running in:",
          "replacement": "Environment context you are running in:",
          "allOccurrences": true
        },
        {
          "kind": "prepend_system_block",
          "text": "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
          "idempotencyKey": "claude-agent-sdk-identity"
        },
        {
          "kind": "inject_billing_header",
          "entrypoint": "sdk-cli",
          "versionFormat": "ex-machina",
          "cchAlgo": "sha256-first-user",
          "buildRevision": "1f2"
        }
      ]
    },
    "gemini-cli": {
      "enabled": true,
      "pipeline": [
        {
          "kind": "drop_paragraph_if_contains",
          "needles": [
            "github.com/anomalyco/opencode",
            "opencode.ai/docs",
            "github.com/cline/cline",
            "github.com/getcursor/cursor",
            "continue.dev",
            "github.com/open-webui/open-webui",
            "openwebui.com",
            "docs.openwebui.com",
            "@earendil-works/pi-coding-agent",
            "/.pi/",
            "Pi documentation (read only when the user asks about pi itself",
            "For questions about Amp itself",
            "Amp Thread URL:",
            "When referencing an Amp thread in a user-facing response",
            "amp.create_github_subscription",
            "The Terminal tab on ampcode.com",
            "hermes-agent.nousresearch.com",
            "github.com/NousResearch/hermes-agent"
          ]
        },
        {
          "kind": "drop_paragraph_if_starts_with",
          "prefixes": [
            "You are OpenCode",
            "You are Open WebUI",
            "You are Hermes Agent"
          ]
        },
        {
          "kind": "replace_text",
          "match": "if OpenCode honestly",
          "replacement": "if the assistant honestly",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Here is some useful information about the environment you are running in:",
          "replacement": "Environment context you are running in:",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "You are Amp, an autonomous coding agent",
          "replacement": "You are an autonomous coding agent",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": " Commits made by Amp carry an `Amp-Thread-ID` trailer; call read_thread on that thread and ask how the work was produced, including commands, fixtures, scripts, and post-processing, then reuse that method unless the user asks for a different one.",
          "replacement": "",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Use manage_amp to manage Amp settings, projects, and other account configuration.",
          "replacement": "",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "For Amp's own tool connection failures",
          "replacement": "When one of your own tools fails to connect",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "A thread is a persistent Amp conversation",
          "replacement": "A thread is a persistent conversation",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows up to two as buttons",
          "replacement": "The client shows up to two as buttons",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp removes the block from the message it shows",
          "replacement": "The client removes the block from the message it shows",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows buttons that ship or push the work",
          "replacement": "The client shows buttons that ship or push the work",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows the label as a button that copies the block",
          "replacement": "The client shows the label as a button that copies the block",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "which Amp uploads when you send the reply",
          "replacement": "which the client uploads when you send the reply",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "Amp shows their name and notifies them",
          "replacement": "The client shows their name and notifies them",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "survive Amp CLI updates and orb pause/resume",
          "replacement": "survive CLI updates and orb pause/resume",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "started from the Amp CLI shares its service cgroup and is killed when the Amp CLI updates or restarts",
          "replacement": "started from the CLI shares its service cgroup and is killed when the CLI updates or restarts",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "killed when the Amp CLI updates or restarts",
          "replacement": "killed when the CLI updates or restarts",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "In Amp this sandbox is called an orb",
          "replacement": "This sandbox is called an orb",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "This orb uses Amp's built-in E2B provider",
          "replacement": "This orb uses a built-in E2B provider",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "show the Amp sign-in page",
          "replacement": "show the sign-in page",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "get Amp\u2019s review widget injected",
          "replacement": "get a review widget injected",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "the user connected GitLab in Amp",
          "replacement": "the user connected GitLab in the client",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "https://ampcode.com/docs/orbs",
          "replacement": "the orb setup docs",
          "allOccurrences": true
        },
        {
          "kind": "replace_text",
          "match": "https://example.onamp.dev",
          "replacement": "https://example.portal.test",
          "allOccurrences": true
        },
        {
          "kind": "replace_regex",
          "pattern": " or an Amp project remote \\(`https://ampcode\\.com/@<namespace>/<project>`\\)",
          "replacement": ""
        },
        {
          "kind": "replace_regex",
          "pattern": " Link a commit that is not pushed yet with `amp-changes:commit/<sha>` instead, which opens it in the Changes pane, for example \\[`abc1234`\\]\\(amp-changes:commit/abc1234\\)\\.",
          "replacement": ""
        },
        {
          "kind": "replace_regex",
          "pattern": " Amp plugin and skill repositories \\(`/git/@<namespace>/-/\\.\\.\\.`\\) have no commit pages, so write their SHAs as plain code\\.",
          "replacement": ""
        },
        {
          "kind": "prepend_system_block",
          "text": "You are Gemini CLI, an interactive CLI agent specializing in software engineering tasks. You are currently operating in **Default** mode. Your primary goal is to help users safely and effectively.",
          "skipIfContains": "You are Gemini CLI"
        }
      ]
    }
  }
};

test("defaults parity: DEFAULT_SYSTEM_TRANSFORMS_CONFIG matches the UI mirror snapshot", () => {
  assert.deepEqual(
    JSON.parse(JSON.stringify(DEFAULT_SYSTEM_TRANSFORMS_CONFIG)),
    UI_DEFAULTS_SNAPSHOT,
    "Server DEFAULT_SYSTEM_TRANSFORMS_CONFIG drifted from the UI mirror in " +
      "src/app/(dashboard)/dashboard/settings/components/RoutingTab.tsx " +
      "(DEFAULT_SYSTEM_TRANSFORMS_CLIENT). Update both in the same commit."
  );
});
