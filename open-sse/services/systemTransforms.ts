/**
 * System Transforms — generic, per-provider, config-driven body normalization.
 *
 * Generalises the CC-bridge-only transforms (`ccBridgeTransforms.ts`) into
 * a per-provider registry so the same pipeline DSL can run against ANY
 * provider's request body: native `claude` OAuth, `anthropic-compatible-cc-*`
 * bridge, `gemini`, `codex`, `openai`, etc.
 *
 * Each provider has its own `{ enabled, pipeline }`. Defaults shipped:
 *   - `claude`: obfuscate_words ON (adds Open WebUI words on top of native
 *     ZWJ pass). Billing+sentinel handled by native code (executors/base.ts
 *     :753-782); DSL on this path does NOT inject billing.
 *   - `anthropic-compatible-cc-*`: full T4-200 pipeline (anchors + identity
 *     prefixes + replacements + prepend identity + inject_billing_header).
 *   - all other providers: `{ enabled: false, pipeline: [] }`.
 *
 * Adds a new op kind `obfuscate_words` (ZWJ insertion driven by configurable
 * word list, replaces the hardcoded `claudeCodeObfuscation.ts` defaults for
 * users who opt-in).
 *
 * Migration: legacy `ccBridgeTransforms` config (single-pipeline shape) is
 * accepted and normalized into `systemTransforms.providers["anthropic-compatible-cc-*"]`.
 *
 * Reference: OmniRoute issue #2260 + comment 4459544580 (Open WebUI bypass).
 */

import {
  applyCcBridgeTransformPipeline,
  CLAUDE_AGENT_SDK_IDENTITY,
  DEFAULT_CC_BRIDGE_PIPELINE,
  DEFAULT_IDENTITY_PREFIXES,
  DEFAULT_PARAGRAPH_REMOVAL_ANCHORS,
  DEFAULT_TEXT_REPLACEMENTS,
  extractSystemBlocksFromMessages,
  writeSystemBlocksToMessages,
} from "./ccBridgeTransforms.ts";
import type {
  CcBridgeTransformsConfig,
  ReplaceTextOp,
  SystemBlock,
  TransformOp as BaseTransformOp,
} from "./ccBridgeTransforms.ts";

// Re-export base DSL types so external callers depend only on systemTransforms.
export {
  CLAUDE_AGENT_SDK_IDENTITY,
  DEFAULT_CC_BRIDGE_PIPELINE,
  DEFAULT_IDENTITY_PREFIXES,
  DEFAULT_PARAGRAPH_REMOVAL_ANCHORS,
  DEFAULT_TEXT_REPLACEMENTS,
};

// ────────────────────────────────────────────────────────────────────────────
// DSL — extends base TransformOp with the new `obfuscate_words` op kind.
// ────────────────────────────────────────────────────────────────────────────

export interface ObfuscateWordsOp {
  kind: "obfuscate_words";
  /** Words to obfuscate via zero-width joiner insertion. Case-insensitive. */
  words: string[];
  /** Where to apply obfuscation. Defaults to ["system", "messages", "tools"]. */
  targets?: Array<"system" | "messages" | "tools">;
}

export type TransformOp = BaseTransformOp | ObfuscateWordsOp;

export interface ProviderTransformsConfig {
  enabled: boolean;
  pipeline: TransformOp[];
}

export interface SystemTransformsConfig {
  providers: Record<string, ProviderTransformsConfig>;
}

// ────────────────────────────────────────────────────────────────────────────
// Default word lists (legacy hardcoded + OpenWebUI additions).
// ────────────────────────────────────────────────────────────────────────────

/**
 * Default obfuscation word list — current hardcoded set from
 * `claudeCodeObfuscation.ts` PLUS Open WebUI additions per issue #2260
 * comment 4459544580.
 */
export const DEFAULT_OBFUSCATE_WORDS = [
  // legacy hardcoded set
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
  // Open WebUI additions
  "openwebui",
  "open-webui",
  // Do not add "hermes" / "hermes-agent" here. #8350 is handled by
  // HERMES_PARAGRAPH_ANCHORS + HERMES_IDENTITY_PREFIXES (system-prompt
  // drops only). ZWJ on the short substring "hermes" rewrites user
  // messages and hostnames (#10484).
];

/**
 * Open WebUI paragraph anchors — URLs identifying Open WebUI deployments.
 * Added on top of `DEFAULT_PARAGRAPH_REMOVAL_ANCHORS` for the CC bridge
 * default pipeline.
 */
export const OPENWEBUI_PARAGRAPH_ANCHORS = [
  "github.com/open-webui/open-webui",
  "openwebui.com",
  "docs.openwebui.com",
];

/** Open WebUI identity paragraph prefixes. */
export const OPENWEBUI_IDENTITY_PREFIXES = ["You are Open WebUI"];

export const PI_PARAGRAPH_ANCHORS = [
  "@earendil-works/pi-coding-agent",
  "/.pi/",
  "Pi documentation (read only when the user asks about pi itself",
];

/**
 * Amp (ampcode.com) paragraph anchors — harness documentation and plumbing
 * paragraphs from Amp's system prompt. Verified paragraph-by-paragraph against
 * a captured `claude-opus-5-5` request on the native `claude` provider.
 *
 * Every anchor matches only paragraphs that carry no coding behavior: doc
 * pointers, thread-link formatting, Amp-only server tool names, and orb
 * terminal plumbing. Amp's identity paragraph is rewritten instead of dropped
 * (see AMP_TEXT_REPLACEMENTS), because Amp fuses its identity with its core
 * autonomy instructions in one paragraph.
 *
 * The docs anchor is the pointer paragraph's phrase, not `ampcode.com/docs`:
 * the orb missing-tool paragraph also links `ampcode.com/docs/orbs` and still
 * tells the agent how to prepare an orb, so it must survive.
 */
export const AMP_PARAGRAPH_ANCHORS = [
  "For questions about Amp itself",
  "Amp Thread URL:",
  "When referencing an Amp thread in a user-facing response",
  "For Amp's own tool connection failures",
  "amp.create_github_subscription",
  "The Terminal tab on ampcode.com",
];

/**
 * Amp mention rewrites.
 *
 * The first entry rewrites Amp's identity in place: its first paragraph opens
 * with "You are Amp, an autonomous coding agent." followed by instructions the
 * request still needs, so the paragraph cannot be dropped.
 *
 * The rest neutralise vendor prose that identifies the harness (identity,
 * UI copy, product URLs) without touching anything the request must execute.
 * Literal command names, file paths and tool names (\`amp orb ...\`,
 * \`.amp/...\`, \`manage_amp\`, \`create_thread\`, ...) stay verbatim: rewriting them
 * would break the tool calls the model has to emit.
 */
export const AMP_TEXT_REPLACEMENTS: Array<{ match: string; replacement: string }> = [
  {
    match: "You are Amp, an autonomous coding agent",
    replacement: "You are an autonomous coding agent",
  },
  {
    match: " Commits made by Amp carry an `Amp-Thread-ID` trailer; call read_thread on that thread and ask how the work was produced, including commands, fixtures, scripts, and post-processing, then reuse that method unless the user asks for a different one.",
    replacement: "",
  },
  {
    match: "Use manage_amp to manage Amp settings, projects, and other account configuration.",
    replacement: "",
  },
  {
    match: "A thread is a persistent Amp conversation",
    replacement: "A thread is a persistent conversation",
  },
  {
    match: "Amp shows up to two as buttons",
    replacement: "The client shows up to two as buttons",
  },
  {
    match: "Amp removes the block from the message it shows",
    replacement: "The client removes the block from the message it shows",
  },
  {
    match: "Amp shows buttons that ship or push the work",
    replacement: "The client shows buttons that ship or push the work",
  },
  {
    match: "Amp shows the label as a button that copies the block",
    replacement: "The client shows the label as a button that copies the block",
  },
  {
    match: "which Amp uploads when you send the reply",
    replacement: "which the client uploads when you send the reply",
  },
  {
    match: "Amp shows their name and notifies them",
    replacement: "The client shows their name and notifies them",
  },
  {
    match: "survive Amp CLI updates and orb pause/resume",
    replacement: "survive CLI updates and orb pause/resume",
  },
  {
    match: "started from the Amp CLI shares its service cgroup and is killed when the Amp CLI updates or restarts",
    replacement: "started from the CLI shares its service cgroup and is killed when the CLI updates or restarts",
  },
  {
    match: "killed when the Amp CLI updates or restarts",
    replacement: "killed when the CLI updates or restarts",
  },
  {
    match: "In Amp this sandbox is called an orb",
    replacement: "This sandbox is called an orb",
  },
  {
    match: "This orb uses Amp's built-in E2B provider",
    replacement: "This orb uses a built-in E2B provider",
  },
  {
    match: "show the Amp sign-in page",
    replacement: "show the sign-in page",
  },
  {
    match: "get Amp’s review widget injected",
    replacement: "get a review widget injected",
  },
  {
    match: "the user connected GitLab in Amp",
    replacement: "the user connected GitLab in the client",
  },
  {
    match: "https://ampcode.com/docs/orbs",
    replacement: "the orb setup docs",
  },
  {
    match: "https://example.onamp.dev",
    replacement: "https://example.portal.test",
  },
];

/**
 * Amp sentence removals for paragraphs that also carry behavior worth keeping.
 *
 * The commit-link paragraph is generic guidance plus three Amp-only clauses
 * (`ampcode.com/@<namespace>`, the `amp-changes:commit/` scheme, and
 * `/git/@<namespace>` repositories). Dropping the paragraph would lose the
 * generic rule, so the clauses are removed in place instead.
 */
/**
 * Amp paragraphs that only a stricter profile would drop, kept out of the
 * default pipeline because each one carries capability:
 *
 * - `You are running inside a secure E2B sandbox` is the body of the orb's
 *   generated `~/.config/amp/AGENTS.md`: supervised services
 *   (`amp orb service start`), the shared tmux session, and the
 *   `.amp/in/artifacts` and `.amp/in/orb-backup` conventions.
 * - `Sandbox portal URLs:` is the orb portal/terminal/desktop guidance: portal
 *   URLs, the review widget, `amp-terminal`, and `amp-desktop-run`.
 *
 * Dropping both removes a further 7,527 chars and takes the remaining Amp
 * mentions from 45 to 17, at the cost of every orb workflow instruction. Add
 * these to the provider pipeline in
 * Settings -> Routing -> System-block Transform Pipeline when that trade is
 * wanted; the defaults leave them in place.
 */
export const AMP_STRICT_PARAGRAPH_ANCHORS = [
  "You are running inside a secure E2B sandbox",
  "Sandbox portal URLs:",
];

export const AMP_REGEX_REPLACEMENTS: Array<{ pattern: string; replacement: string }> = [
  {
    pattern:
      " or an Amp project remote \\(`https://ampcode\\.com/@<namespace>/<project>`\\)",
    replacement: "",
  },
  {
    pattern:
      " Link a commit that is not pushed yet with `amp-changes:commit/<sha>` instead, which opens it in the Changes pane, for example \\[`abc1234`\\]\\(amp-changes:commit/abc1234\\)\\.",
    replacement: "",
  },
  {
    pattern:
      " Amp plugin and skill repositories \\(`/git/@<namespace>/-/\\.\\.\\.`\\) have no commit pages, so write their SHAs as plain code\\.",
    replacement: "",
  },
];

/**
 * Hermes (NousResearch/hermes-agent) paragraph anchors — the doc-link
 * paragraph injected by `agent/prompt_builder.py` on the upstream CLI.
 * Added on top of the other anchor lists for #8350.
 */
export const HERMES_PARAGRAPH_ANCHORS = [
  "hermes-agent.nousresearch.com",
  "github.com/NousResearch/hermes-agent",
];

/** Hermes identity paragraph prefixes ("You are Hermes Agent, ..."). */
export const HERMES_IDENTITY_PREFIXES = ["You are Hermes Agent"];

// ────────────────────────────────────────────────────────────────────────────
// Per-provider defaults.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Provider key for the native Claude OAuth path (`executors/base.ts`).
 * Billing+sentinel is already prepended by native code; DSL on this path
 * runs cosmetic ops only (no `inject_billing_header`).
 */
export const PROVIDER_CLAUDE = "claude";

/**
 * Provider key prefix for the Claude-Code-compatible bridge.
 * `claudeCodeCompatible.ts` invokes the pipeline via
 * `applyCcBridgeTransformPipeline` (kept for backward compatibility).
 */
export const PROVIDER_CC_BRIDGE = "anthropic-compatible-cc";

/**
 * Provider key for the Gemini CLI (`gemini-cli` / `gemini_cli`) Code Assist path.
 */
export const PROVIDER_GEMINI_CLI = "gemini-cli";

/**
 * Exact interactive default preamble from upstream `google-gemini/gemini-cli`
 * (`packages/core/src/prompts/snippets.ts:191-195`).
 */
export const GEMINI_CLI_SYSTEM_PREAMBLE =
  "You are Gemini CLI, an interactive CLI agent specializing in software engineering tasks. You are currently operating in **Default** mode. Your primary goal is to help users safely and effectively.";

/**
 * Default pipeline for the native `claude` provider path.
 *
 * Cosmetic ops only — native executor already injects billing+sentinel
 * (`executors/base.ts:759-784`), so this pipeline deliberately OMITS
 * `prepend_system_block` and `inject_billing_header` to avoid double-prepend
 * and prompt-cache prefix breakage (see issue #1712, native comment block
 * `executors/base.ts:624-631`).
 *
 * Plugin parity (`@ex-machina/opencode-anthropic-auth`): drops 3rd-party-agent
 * anchor paragraphs (anomalyco/opencode, cline, getcursor/cursor, continue.dev,
 * Open WebUI, Pi docs), drops "You are OpenCode" / "You are Open WebUI" identity
 * paragraphs, replaces the "Here is some useful information about the
 * environment you are running in:" billing-gate trigger phrase, and ZWJ
 * obfuscates sensitive client words. Without these, the native OAuth path
 * leaks third-party-agent signals into `/v1/messages` and Anthropic returns
 * `[400] Third-party apps now draw from extra usage, not plan limits.` —
 * verified against opencode→OmniRoute→Anthropic with claude-opus-4-7 OAuth.
 */
export const DEFAULT_CLAUDE_PIPELINE: TransformOp[] = [
  // Drop paragraphs containing 3rd-party-agent anchors (anomalyco/opencode,
  // opencode.ai/docs, cline, getcursor/cursor, continue.dev, Open WebUI, Pi docs,
  // Amp docs/thread plumbing).
  {
    kind: "drop_paragraph_if_contains",
    needles: [
      ...DEFAULT_PARAGRAPH_REMOVAL_ANCHORS,
      ...OPENWEBUI_PARAGRAPH_ANCHORS,
      ...PI_PARAGRAPH_ANCHORS,
      ...AMP_PARAGRAPH_ANCHORS,
      ...HERMES_PARAGRAPH_ANCHORS,
    ],
  },
  // Drop "You are OpenCode" + "You are Open WebUI" + "You are Hermes Agent"
  // identity paragraphs.
  {
    kind: "drop_paragraph_if_starts_with",
    prefixes: [
      ...DEFAULT_IDENTITY_PREFIXES,
      ...OPENWEBUI_IDENTITY_PREFIXES,
      ...HERMES_IDENTITY_PREFIXES,
    ],
  },
  // Replace the "Here is some useful information about the environment you are
  // running in:" billing-gate trigger phrase + the "if OpenCode honestly"
  // phrase-shape filter (DEFAULT_TEXT_REPLACEMENTS from ccBridgeTransforms.ts),
  // plus the Amp harness identity (AMP_TEXT_REPLACEMENTS).
  ...DEFAULT_TEXT_REPLACEMENTS.concat(AMP_TEXT_REPLACEMENTS).map<ReplaceTextOp>((r) => ({
    kind: "replace_text" as const,
    match: r.match,
    replacement: r.replacement,
    allOccurrences: true,
  })),
  ...AMP_REGEX_REPLACEMENTS.map<TransformOp>((r) => ({
    kind: "replace_regex" as const,
    pattern: r.pattern,
    replacement: r.replacement,
  })),
  // ZWJ obfuscation of sensitive client words (opencode, cline, cursor, …,
  // openwebui). Layers on top of the legacy `obfuscateInBody` pass at
  // `executors/base.ts:622` (which only covers `DEFAULT_SENSITIVE_WORDS`).
  {
    kind: "obfuscate_words",
    words: [...DEFAULT_OBFUSCATE_WORDS],
    targets: ["system", "messages", "tools"],
  },
];

/**
 * Default pipeline for the CC bridge provider.
 *
 * Wraps the existing `DEFAULT_CC_BRIDGE_PIPELINE` (T4-200 proven layout)
 * and layers Open WebUI defenses on top: extra paragraph anchors + ZWJ
 * obfuscation of Open WebUI words.
 */
export const DEFAULT_CC_BRIDGE_PROVIDER_PIPELINE: TransformOp[] = [
  // Extra Open WebUI anchors (the base pipeline only carries OpenCode/Cline/
  // Cursor/Continue anchors).
  {
    kind: "drop_paragraph_if_contains",
    needles: [...OPENWEBUI_PARAGRAPH_ANCHORS],
  },
  {
    kind: "drop_paragraph_if_starts_with",
    prefixes: [...OPENWEBUI_IDENTITY_PREFIXES],
  },
  // ZWJ obfuscate Open WebUI words across system+messages+tools.
  {
    kind: "obfuscate_words",
    words: ["openwebui", "open-webui"],
    targets: ["system", "messages", "tools"],
  },
  // Base CC bridge pipeline (anchors + identity prefixes + replacements +
  // prepend SDK identity + inject billing header).
  ...DEFAULT_CC_BRIDGE_PIPELINE,
];

/**
 * Default pipeline for `gemini-cli` (`gemini_cli`).
 *
 * Drops third-party client anchor and identity paragraphs (OpenCode, Open WebUI,
 * Pi, Amp, Hermes Agent), applies standard phrase replacements, and prepends the
 * authentic Gemini CLI preamble unless `"You are Gemini CLI"` is already present.
 */
export const DEFAULT_GEMINI_CLI_PIPELINE: TransformOp[] = [
  {
    kind: "drop_paragraph_if_contains",
    needles: [
      ...DEFAULT_PARAGRAPH_REMOVAL_ANCHORS,
      ...OPENWEBUI_PARAGRAPH_ANCHORS,
      ...PI_PARAGRAPH_ANCHORS,
      ...AMP_PARAGRAPH_ANCHORS,
      ...HERMES_PARAGRAPH_ANCHORS,
    ],
  },
  {
    kind: "drop_paragraph_if_starts_with",
    prefixes: [
      ...DEFAULT_IDENTITY_PREFIXES,
      ...OPENWEBUI_IDENTITY_PREFIXES,
      ...HERMES_IDENTITY_PREFIXES,
    ],
  },
  ...DEFAULT_TEXT_REPLACEMENTS.concat(AMP_TEXT_REPLACEMENTS).map<ReplaceTextOp>((r) => ({
    kind: "replace_text" as const,
    match: r.match,
    replacement: r.replacement,
    allOccurrences: true,
  })),
  ...AMP_REGEX_REPLACEMENTS.map<TransformOp>((r) => ({
    kind: "replace_regex" as const,
    pattern: r.pattern,
    replacement: r.replacement,
  })),
  {
    kind: "prepend_system_block",
    text: GEMINI_CLI_SYSTEM_PREAMBLE,
    skipIfContains: "You are Gemini CLI",
  },
];

export const DEFAULT_SYSTEM_TRANSFORMS_CONFIG: SystemTransformsConfig = {
  providers: {
    [PROVIDER_CLAUDE]: {
      // Enabled by default — matches the module-level docstring ("claude:
      // obfuscate_words ON …") and closes the native-OAuth third-party-agent
      // leak that surfaces as `[400] Third-party apps now draw from extra
      // usage` when opencode (or any non-claude-cli client) hits OmniRoute's
      // `/v1/chat/completions` endpoint with a `claude/*` model slug. User
      // overrides via Settings UI (setSystemTransformsConfig) still win.
      enabled: true,
      pipeline: DEFAULT_CLAUDE_PIPELINE,
    },
    [PROVIDER_CC_BRIDGE]: {
      enabled: true,
      pipeline: DEFAULT_CC_BRIDGE_PROVIDER_PIPELINE,
    },
    [PROVIDER_GEMINI_CLI]: {
      enabled: true,
      pipeline: DEFAULT_GEMINI_CLI_PIPELINE,
    },
  },
};

// ────────────────────────────────────────────────────────────────────────────
// Body shape helpers (mirrors ccBridgeTransforms.ts internals).
// ────────────────────────────────────────────────────────────────────────────

interface RequestBody {
  system?: unknown;
  messages?: unknown;
  tools?: unknown;
  [key: string]: unknown;
}

// ────────────────────────────────────────────────────────────────────────────
// Op: obfuscate_words (the only op kind beyond the base set).
// ────────────────────────────────────────────────────────────────────────────

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ZWJ = "\u200d";

function obfuscateWord(word: string): string {
  if (word.length <= 1) return word;
  return word[0] + ZWJ + word.slice(1);
}

/**
 * Stateless variant of `obfuscateSensitiveWords` — uses the supplied word
 * list instead of the module-level singleton, so concurrent requests with
 * different op configs do not race.
 */
// Per-word regex cache: obfuscateWithList runs over the whole request body on every
// request when obfuscation is enabled, recompiling one RegExp per word each time. The
// word list is stable per op config, so memoize. Bounded by distinct configured words
// (with a defensive cap). Global regexes are safe to reuse: String.replace resets lastIndex.
const _obfuscationRegexCache = new Map<string, RegExp>();
function getObfuscationRegex(word: string): RegExp {
  let regex = _obfuscationRegexCache.get(word);
  if (!regex) {
    if (_obfuscationRegexCache.size > 2000) _obfuscationRegexCache.clear();
    regex = new RegExp(escapeRegex(word), "gi");
    _obfuscationRegexCache.set(word, regex);
  }
  return regex;
}

function obfuscateWithList(text: string, words: string[]): string {
  if (!text || words.length === 0) return text;
  let result = text;
  for (const word of words) {
    if (!word) continue;
    const regex = getObfuscationRegex(word);
    result = result.replace(regex, (match) => obfuscateWord(match));
  }
  return result;
}

function applyObfuscateWords(
  body: RequestBody,
  op: ObfuscateWordsOp,
  options?: { systemOriginatedFromMessages?: boolean }
): void {
  const words = op.words || [];
  if (words.length === 0) return;
  const targets =
    op.targets && op.targets.length > 0 ? op.targets : ["system", "messages", "tools"];

  if (
    targets.includes("system") ||
    (options?.systemOriginatedFromMessages && targets.includes("messages"))
  ) {
    if (typeof body.system === "string") {
      body.system = obfuscateWithList(body.system, words);
    } else if (Array.isArray(body.system)) {
      for (const block of body.system as Array<Record<string, unknown>>) {
        if (typeof block.text === "string") {
          block.text = obfuscateWithList(block.text, words);
        }
      }
    } else if (
      body.system === undefined &&
      !targets.includes("messages") &&
      Array.isArray(body.messages)
    ) {
      for (const msg of body.messages as Array<Record<string, unknown>>) {
        if (msg?.role !== "system") continue;
        if (typeof msg.content === "string") {
          msg.content = obfuscateWithList(msg.content, words);
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content as Array<Record<string, unknown>>) {
            if (block && typeof block === "object" && typeof block.text === "string") {
              block.text = obfuscateWithList(block.text, words);
            }
          }
        }
      }
    }
  }

  if (targets.includes("messages") && Array.isArray(body.messages)) {
    for (const msg of body.messages as Array<Record<string, unknown>>) {
      if (msg?.role === "system" && body.system !== undefined) continue;
      const content = msg.content;
      if (typeof content === "string") {
        msg.content = obfuscateWithList(content, words);
      } else if (Array.isArray(content)) {
        // A signed Anthropic thinking turn covers its text siblings too. Leave
        // the entire turn byte-for-byte intact so its signature remains valid.
        const blocks = content as Array<Record<string, unknown>>;
        const hasSignedThinking = blocks.some(
          (block) => block?.type === "thinking" || block?.type === "redacted_thinking"
        );
        if (!hasSignedThinking) {
          for (const block of blocks) {
            if (typeof block.text === "string") {
              block.text = obfuscateWithList(block.text, words);
            }
          }
        }
      }
    }
  }

  if (targets.includes("tools") && Array.isArray(body.tools)) {
    for (const tool of body.tools as Array<Record<string, unknown>>) {
      if (typeof tool.description === "string") {
        tool.description = obfuscateWithList(tool.description, words);
      }
      const fn = tool.function as Record<string, unknown> | undefined;
      if (fn && typeof fn.description === "string") {
        fn.description = obfuscateWithList(fn.description, words);
      }
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Pipeline executor (delegates base ops to applyCcBridgeTransformPipeline).
// ────────────────────────────────────────────────────────────────────────────

export interface ApplyPipelineResult {
  body: RequestBody;
  appliedOpKinds: string[];
}

function isObfuscateWordsOp(op: TransformOp): op is ObfuscateWordsOp {
  return op.kind === "obfuscate_words";
}

/**
 * Apply a pipeline of generic transforms to a request body.
 *
 * Strategy:
 *   1. Split the pipeline into runs of `obfuscate_words` ops vs base ops.
 *   2. Base-op runs delegate to `applyCcBridgeTransformPipeline` (preserves
 *      the well-tested base executor, including ordering semantics).
 *   3. `obfuscate_words` ops mutate the body in place between base-op runs.
 *
 * This preserves declared order (e.g. drop paragraphs first → obfuscate
 * what survives) while reusing the existing executor.
 */
export function applyTransformPipeline(
  body: RequestBody,
  pipeline: TransformOp[]
): ApplyPipelineResult {
  if (!body || typeof body !== "object") return { body, appliedOpKinds: [] };
  if (!Array.isArray(pipeline) || pipeline.length === 0) {
    return { body, appliedOpKinds: [] };
  }

  const isMessagesOnly = body.system === undefined && Array.isArray(body.messages);
  if (isMessagesOnly) {
    body.system = extractSystemBlocksFromMessages(
      body.messages as Parameters<typeof extractSystemBlocksFromMessages>[0]
    );
  }

  const appliedOpKinds: string[] = [];
  let baseRun: BaseTransformOp[] = [];

  const flushBaseRun = () => {
    if (baseRun.length === 0) return;
    const config: CcBridgeTransformsConfig = { enabled: true, pipeline: baseRun };
    // Local `RequestBody` interface is intentionally looser than the strict one
    // exported by ccBridgeTransforms — system transforms accept any shape.
    const result = applyCcBridgeTransformPipeline(
      body as Parameters<typeof applyCcBridgeTransformPipeline>[0],
      config
    );
    appliedOpKinds.push(...result.appliedOpKinds);
    baseRun = [];
  };

  for (const op of pipeline) {
    if (isObfuscateWordsOp(op)) {
      flushBaseRun();
      applyObfuscateWords(body, op, { systemOriginatedFromMessages: isMessagesOnly });
      appliedOpKinds.push(op.kind);
    } else {
      baseRun.push(op);
    }
  }
  flushBaseRun();

  if (isMessagesOnly && Array.isArray(body.messages)) {
    const finalBlocks = Array.isArray(body.system) ? (body.system as SystemBlock[]) : [];
    body.messages = writeSystemBlocksToMessages(
      body.messages as Parameters<typeof writeSystemBlocksToMessages>[0],
      finalBlocks
    );
    delete body.system;
  }

  return { body, appliedOpKinds };
}

/**
 * Apply the configured per-provider pipeline to `body`. No-op when the
 * provider is unconfigured or disabled.
 *
 * `providerId` matches OmniRoute's provider key (`claude`,
 * `anthropic-compatible-cc-…`, `gemini`, etc.). For CC bridge providers,
 * the bridge-prefix match falls back to the `PROVIDER_CC_BRIDGE` key so
 * a single config entry covers every cc/* variant.
 */
export function applySystemTransformPipeline(
  providerId: string,
  body: RequestBody,
  config: SystemTransformsConfig = getSystemTransformsConfig()
): ApplyPipelineResult {
  if (!body || typeof body !== "object") return { body, appliedOpKinds: [] };
  if (!config || !config.providers) return { body, appliedOpKinds: [] };

  const providerConfig = resolveProviderConfig(providerId, config);
  if (!providerConfig || !providerConfig.enabled) {
    return { body, appliedOpKinds: [] };
  }

  return applyTransformPipeline(body, providerConfig.pipeline);
}

function resolveProviderConfig(
  providerId: string,
  config: SystemTransformsConfig
): ProviderTransformsConfig | undefined {
  if (!providerId) return undefined;
  const normalizedId = providerId === "gemini_cli" ? PROVIDER_GEMINI_CLI : providerId;
  const exact = config.providers[normalizedId] ?? config.providers[providerId];
  if (exact) return exact;

  // CC bridge providers (anthropic-compatible-cc-*) all share one config.
  if (normalizedId.startsWith(`${PROVIDER_CC_BRIDGE}-`) || normalizedId === PROVIDER_CC_BRIDGE) {
    return config.providers[PROVIDER_CC_BRIDGE];
  }
  return undefined;
}

// ────────────────────────────────────────────────────────────────────────────
// Runtime singleton.
// ────────────────────────────────────────────────────────────────────────────

// Backed by globalThis so the config is shared across the SEPARATE webpack module
// graphs Next.js builds for `instrumentation.ts` (boot-time hydration via
// applyRuntimeSettings → setSystemTransformsConfig) and the app-route / open-sse
// executors (per-request reads in base.ts / claudeCodeCompatible.ts). A module-local
// `let` is duplicated per graph, so a Settings-UI override applied at boot never
// reaches the request path (the #5312-class module-graph bug; the protective
// compiled default still runs, but operator customizations were silently dropped).
// Mirrors systemPrompt.ts (#2470) and thinkingBudget.ts (#5312).
const GLOBAL_KEY = "__omniroute_systemTransforms_config__";
const _store = globalThis as unknown as Record<string, SystemTransformsConfig | undefined>;

function getStore(): SystemTransformsConfig {
  if (!_store[GLOBAL_KEY]) {
    _store[GLOBAL_KEY] = DEFAULT_SYSTEM_TRANSFORMS_CONFIG;
  }
  return _store[GLOBAL_KEY]!;
}

/**
 * Replace the active system-transforms config. Called from
 * `runtimeSettings.applySystemTransformsSection()` on Settings UI save.
 *
 * Accepts a legacy `CcBridgeTransformsConfig` shape (single-provider) and
 * migrates it into `providers[PROVIDER_CC_BRIDGE]`.
 */
export function setSystemTransformsConfig(input: unknown): void {
  if (!input || typeof input !== "object") {
    _store[GLOBAL_KEY] = DEFAULT_SYSTEM_TRANSFORMS_CONFIG;
    return;
  }
  const candidate = input as Record<string, unknown>;

  // Legacy shape: { enabled, pipeline } → migrate to per-provider map.
  if ("pipeline" in candidate && Array.isArray(candidate.pipeline)) {
    _store[GLOBAL_KEY] = {
      providers: {
        ...DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers,
        [PROVIDER_CC_BRIDGE]: {
          enabled: candidate.enabled !== false,
          pipeline: candidate.pipeline as TransformOp[],
        },
      },
    };
    return;
  }

  // Per-provider shape: { providers: Record<string, { enabled, pipeline }> }
  if ("providers" in candidate && candidate.providers && typeof candidate.providers === "object") {
    const next: SystemTransformsConfig = { providers: {} };
    const providers = candidate.providers as Record<string, unknown>;
    for (const [providerId, providerEntry] of Object.entries(providers)) {
      if (!providerEntry || typeof providerEntry !== "object") continue;
      const canonicalId = providerId === "gemini_cli" ? PROVIDER_GEMINI_CLI : providerId;
      // If both canonical `gemini-cli` and alias `gemini_cli` are present,
      // canonical `gemini-cli` deterministically takes precedence regardless of key order.
      if (
        canonicalId !== providerId &&
        providers[canonicalId] &&
        typeof providers[canonicalId] === "object"
      ) {
        continue;
      }
      const entry = providerEntry as Record<string, unknown>;
      next.providers[canonicalId] = {
        enabled: entry.enabled !== false,
        pipeline: Array.isArray(entry.pipeline) ? (entry.pipeline as TransformOp[]) : [],
      };
    }
    // Merge defaults for any unset provider — keeps ZWJ on by default even
    // when the user only configured one provider explicitly.
    for (const [providerId, providerDefault] of Object.entries(
      DEFAULT_SYSTEM_TRANSFORMS_CONFIG.providers
    )) {
      if (!next.providers[providerId]) {
        next.providers[providerId] = providerDefault;
      }
    }
    _store[GLOBAL_KEY] = next;
    return;
  }

  _store[GLOBAL_KEY] = DEFAULT_SYSTEM_TRANSFORMS_CONFIG;
}

export function getSystemTransformsConfig(): SystemTransformsConfig {
  return getStore();
}

export function resetSystemTransformsConfig(): void {
  _store[GLOBAL_KEY] = DEFAULT_SYSTEM_TRANSFORMS_CONFIG;
}
