import { z } from "zod";

/**
 * Null-safe numeric field for Gemini `generationConfig`. SDKs serialize unset
 * options as `null`, which `z.coerce.number()` turned into `0` (and booleans into
 * `0`/`1`). `null`/`undefined` mean "unset"; finite numbers and non-empty numeric
 * strings are accepted; booleans, empty/whitespace strings, NaN and Infinity are
 * rejected.
 */
function optionalNumber(options: { int?: boolean; min?: number } = {}) {
  return z
    .unknown()
    .transform((value, ctx) => {
      if (value === null || value === undefined) return undefined;
      const parsed =
        typeof value === "number"
          ? value
          : typeof value === "string" && value.trim() !== ""
            ? Number(value)
            : Number.NaN;
      const fail = (message: string) => {
        ctx.addIssue({ code: "custom", message });
        return z.NEVER;
      };
      if (!Number.isFinite(parsed)) return fail("Expected a finite number");
      if (options.int && !Number.isInteger(parsed)) return fail("Expected an integer");
      if (options.min !== undefined && parsed < options.min) {
        return fail(`Expected a number >= ${options.min}`);
      }
      return parsed;
    })
    .optional();
}

export const geminiPartSchema = z
  .object({
    text: z.string().nullish(),
  })
  .catchall(z.unknown());

export const geminiContentSchema = z
  .object({
    role: z.string().nullish(),
    parts: z.array(geminiPartSchema).nullish(),
  })
  .catchall(z.unknown());

const geminiSystemInstructionSchema = z.union([z.string(), geminiContentSchema]).nullish();

export const v1betaGeminiGenerateSchema = z
  .object({
    contents: z.array(geminiContentSchema).optional(),
    systemInstruction: geminiSystemInstructionSchema,
    system_instruction: geminiSystemInstructionSchema,
    generationConfig: z
      .object({
        stream: z.boolean().optional(),
        maxOutputTokens: optionalNumber({ int: true, min: 1 }),
        temperature: optionalNumber(),
        topP: optionalNumber(),
      })
      .catchall(z.unknown())
      .nullish(),
  })
  .catchall(z.unknown())
  .superRefine((value, ctx) => {
    if (!value.contents && !value.systemInstruction && !value.system_instruction) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "contents or systemInstruction is required",
        path: [],
      });
    }
  });
