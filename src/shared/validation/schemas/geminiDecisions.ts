/** The native Google Gemini Decisions wire schema (not OpenAI chat or System One; #20079). */
import { z } from "zod";
import { parseAndValidatePublicUrl } from "@/shared/network/outboundUrlGuard";
import { MAX_DECISIONS_BODY_BYTES } from "@/shared/constants/bodySize";
import {
  GEMINI_DECISION_MODEL_ID,
  GEMINI_DECISION_QUALIFIED_MODEL_ID,
} from "@omniroute/open-sse/config/decisionsProviders.ts";

export const GEMINI_DECISION_MODEL = GEMINI_DECISION_MODEL_ID;
export const GEMINI_DECISION_PUBLIC_MODEL = GEMINI_DECISION_QUALIFIED_MODEL_ID;
export const MAX_DECISIONS_REQUEST_BYTES = MAX_DECISIONS_BODY_BYTES;
const MAX_INLINE_BYTES = 100 * 1024 * 1024;
const MAX_PDF_BYTES = 50 * 1024 * 1024;
// Collection bounds, checked on the raw body before any per-item validation: a 145 MiB body
// could otherwise hold millions of tiny items, each collecting its own Zod issues.
const MAX_INPUT_BLOCKS = 1000;
const MAX_QUESTIONS = 1000;
const MAX_INSTRUCTION_BLOCKS = 100;
const MAX_CRITERIA = 255;

const MIME_TYPES = {
  image: [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/heic",
    "image/heif",
    "image/gif",
    "image/bmp",
    "image/tiff",
  ],
  audio: [
    "audio/wav",
    "audio/mp3",
    "audio/mpeg",
    "audio/aiff",
    "audio/aac",
    "audio/ogg",
    "audio/flac",
    "audio/m4a",
    "audio/opus",
    "audio/webm",
    "audio/l16",
    "audio/alaw",
    "audio/mulaw",
  ],
  video: [
    "video/mp4",
    "video/mpeg",
    "video/mov",
    "video/avi",
    "video/webm",
    "video/wmv",
    "video/x-flv",
    "video/3gpp",
  ],
  document: ["application/pdf"],
} as const;

type MediaBlock = {
  type: keyof typeof MIME_TYPES;
  mime_type: string;
  data?: string;
  uri?: string;
  resolution?: "low" | "medium" | "high" | "ultra_high";
};

function isPublicHttpsUri(uri: string): boolean {
  try {
    return parseAndValidatePublicUrl(uri).protocol === "https:";
  } catch {
    return false;
  }
}

function isValidBase64(data: string): boolean {
  return data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data);
}

function isInvalidResolution(block: MediaBlock): boolean {
  if (!block.resolution) return false;
  if (block.type === "audio" || block.type === "document") return true;
  return block.type === "video" && block.resolution === "ultra_high";
}

/** The first problem with a media block, or null when it is valid. */
function mediaBlockIssue(block: MediaBlock): string | null {
  if (Boolean(block.data) === Boolean(block.uri)) return "Supply exactly one of data or uri";
  if (!(MIME_TYPES[block.type] as readonly string[]).includes(block.mime_type)) {
    return "Unsupported MIME type for media block";
  }
  if (isInvalidResolution(block)) return "Invalid resolution for media type";
  if (block.uri && !isPublicHttpsUri(block.uri)) return "Media uri must be public HTTPS";
  if (block.data && !isValidBase64(block.data)) return "Invalid base64 media data";
  return null;
}

const textBlock = z.object({ type: z.literal("text"), text: z.string().min(1) }).strict();
const mediaBlock = z
  .object({
    type: z.enum(["image", "audio", "video", "document"]),
    mime_type: z.string().min(1),
    data: z.string().optional(),
    uri: z.string().optional(),
    resolution: z.enum(["low", "medium", "high", "ultra_high"]).optional(),
  })
  .strict()
  .superRefine((block, ctx) => {
    const issue = mediaBlockIssue(block);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  });
const inputBlock = z.union([textBlock, mediaBlock]);
const instructions = z.union([z.string().min(1), textBlock, z.array(textBlock).min(1)]);

const yesNoQuestion = z
  .object({
    type: z.literal("noul"),
    instructions,
    criteria: z
      .object({
        true_description: z.string().optional(),
        false_description: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

// Control characters and Unicode spaces are refused in choice option identifiers.
const UNSAFE_CHOICE_KEY_CHARS =
  /[\u0000-\u001f\u007f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u;

function isValidChoiceKey(key: string): boolean {
  if (!key || key.length > 128 || key.trim() !== key) return false;
  if (new TextEncoder().encode(key).length > 512) return false;
  return !UNSAFE_CHOICE_KEY_CHARS.test(key);
}

const choiceCriteria = z.record(z.string(), z.string()).superRefine((choices, ctx) => {
  const keys = Object.keys(choices);
  if (keys.length < 2 || keys.length > 255) {
    ctx.addIssue({ code: "custom", message: "choice requires 2 to 255 options" });
  }
  if (!keys.every(isValidChoiceKey)) {
    ctx.addIssue({ code: "custom", message: "Invalid choice option identifier" });
  }
});
const choiceQuestion = z
  .object({ type: z.literal("choice"), instructions, criteria: choiceCriteria })
  .strict();
const scoreQuestion = z
  .object({
    type: z.literal("score"),
    instructions,
    criteria: z.array(z.string().min(1)).min(2).max(255),
  })
  .strict();

const question = z.discriminatedUnion("type", [yesNoQuestion, choiceQuestion, scoreQuestion]);
const questionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const input = z.union([z.string().min(1), inputBlock, z.array(inputBlock).min(1)]);

function inlineBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function inlineMediaIssues(body: { input: unknown }): string[] {
  const blocks = Array.isArray(body.input) ? body.input : [body.input];
  const issues: string[] = [];
  let totalInline = 0;
  for (const block of blocks as Array<string | Partial<MediaBlock>>) {
    if (typeof block === "string" || !block?.data) continue;
    const bytes = inlineBytes(block.data);
    if (block.type === "document" && bytes > MAX_PDF_BYTES) {
      issues.push("PDF inline media exceeds 50 MiB");
    }
    totalInline += bytes;
  }
  if (totalInline > MAX_INLINE_BYTES) issues.push("Inline media exceeds 100 MiB per request");
  return issues;
}

const geminiDecisionsBodySchema = z
  .object({
    model: z.enum([GEMINI_DECISION_PUBLIC_MODEL, GEMINI_DECISION_MODEL]),
    input,
    questions: z.record(questionId, question).superRefine((questions, ctx) => {
      const count = Object.keys(questions).length;
      if (count < 1 || count > MAX_QUESTIONS) {
        ctx.addIssue({ code: "custom", message: "questions must contain 1 to 1000 entries" });
      }
    }),
  })
  .strict()
  .superRefine((body, ctx) => {
    for (const message of inlineMediaIssues(body)) ctx.addIssue({ code: "custom", message });
  });

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLongerArray(value: unknown, limit: number): boolean {
  return Array.isArray(value) && value.length > limit;
}

/** True when an array or object holds more than `limit` entries; stops counting past it. */
function exceeds(value: unknown, limit: number): boolean {
  if (Array.isArray(value)) return value.length > limit;
  if (!isRecord(value)) return false;
  let count = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key) && ++count > limit) return true;
  }
  return false;
}

function questionBoundsIssue(question: unknown): string | null {
  if (!isRecord(question)) return null;
  if (isLongerArray(question.instructions, MAX_INSTRUCTION_BLOCKS)) {
    return `question instructions must contain at most ${MAX_INSTRUCTION_BLOCKS} blocks`;
  }
  if (exceeds(question.criteria, MAX_CRITERIA)) {
    return `question criteria must contain at most ${MAX_CRITERIA} entries`;
  }
  return null;
}

/** The first oversized collection of a raw request body, or null. */
function collectionBoundsIssue(raw: RawRecord): string | null {
  if (isLongerArray(raw.input, MAX_INPUT_BLOCKS)) {
    return `input must contain at most ${MAX_INPUT_BLOCKS} blocks`;
  }
  const questions = raw.questions;
  if (!isRecord(questions)) return null;
  if (exceeds(questions, MAX_QUESTIONS)) return "questions must contain 1 to 1000 entries";
  for (const id in questions) {
    if (!Object.hasOwn(questions, id)) continue;
    const issue = questionBoundsIssue(questions[id]);
    if (issue) return issue;
  }
  return null;
}

// Property names are checked before the strict schema runs: Zod copies every unknown key into
// its issues and serializes them again in the error message, so a huge or numerous unknown
// key would multiply in memory. The messages here never echo a key.
const MAX_PROPERTY_NAME_CHARS = 1024;
const TOP_LEVEL_KEYS = new Set(["model", "input", "questions"]);
const INPUT_BLOCK_KEYS = new Set(["type", "text", "mime_type", "data", "uri", "resolution"]);
const QUESTION_KEYS = new Set(["type", "instructions", "criteria"]);
const TEXT_BLOCK_KEYS = new Set(["type", "text"]);
const YES_NO_CRITERIA_KEYS = new Set(["true_description", "false_description"]);

/** An issue when an object has a name over the cap or, given `allowed`, one outside it. */
function propertyNameIssue(
  value: unknown,
  allowed: ReadonlySet<string> | null,
  where: string
): string | null {
  if (!isRecord(value)) return null;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (key.length > MAX_PROPERTY_NAME_CHARS) {
      return `${where} has a property name over ${MAX_PROPERTY_NAME_CHARS} characters`;
    }
    if (allowed && !allowed.has(key)) return `${where} has an unrecognized property`;
  }
  return null;
}

function firstIssue(items: unknown, check: (item: unknown) => string | null): string | null {
  for (const item of Array.isArray(items) ? items : [items]) {
    const issue = check(item);
    if (issue) return issue;
  }
  return null;
}

function questionPropertyIssue(question: unknown): string | null {
  if (!isRecord(question)) return null;
  // Choice criteria are free-form option identifiers: only their length is capped.
  const criteriaKeys = question.type === "noul" ? YES_NO_CRITERIA_KEYS : null;
  return (
    propertyNameIssue(question, QUESTION_KEYS, "question") ??
    firstIssue(question.instructions, (block) =>
      propertyNameIssue(block, TEXT_BLOCK_KEYS, "instruction block")
    ) ??
    propertyNameIssue(question.criteria, criteriaKeys, "question criteria")
  );
}

/** The first oversized or unrecognized property name of a raw request body, or null. */
function propertyNamesIssue(raw: RawRecord): string | null {
  const questions = isRecord(raw.questions) ? raw.questions : {};
  return (
    propertyNameIssue(raw, TOP_LEVEL_KEYS, "request body") ??
    firstIssue(raw.input, (block) => propertyNameIssue(block, INPUT_BLOCK_KEYS, "input block")) ??
    propertyNameIssue(questions, null, "questions") ??
    firstIssue(Object.values(questions), questionPropertyIssue)
  );
}

/** The first oversized collection or property name of a raw request body, or null. */
function geminiDecisionsBoundsIssue(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  return collectionBoundsIssue(raw) ?? propertyNamesIssue(raw);
}

export const geminiDecisionsSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    const issue = geminiDecisionsBoundsIssue(raw);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  })
  // A pipe stops at the first stage's issues: the body schema never sees an oversized body.
  .pipe(geminiDecisionsBodySchema);

export type GeminiDecisionsRequest = z.infer<typeof geminiDecisionsSchema>;
