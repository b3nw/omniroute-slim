import { z } from "zod";
import { createKeySchema } from "./keys";

// safeExtend retains createKeySchema's exclusive-lease refinement. Slim's create schema has no
// model/combo/expiry policy fields yet, so the upstream create-policy fields are added here.
export const importKeySchema = createKeySchema
  .safeExtend({
    id: z.string().uuid().optional(),
    key: z
      .string()
      .min(32)
      .max(256)
      // Unlike bare $, the final assertion also rejects a trailing newline/line separator.
      .regex(/^sk-[A-Za-z0-9_-]+$(?![\s\S])/, {
        message: "Key must have an sk- prefix and contain only ASCII letters, digits, _ or -",
      }),
    modelAccessMode: z.enum(["all", "restricted"]).optional(),
    allowedModels: z.array(z.string().trim().min(1)).max(1000).optional(),
    allowedCombos: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
    expiresAt: z.string().datetime().nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.modelAccessMode === "all" && value.allowedModels && value.allowedModels.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "allowedModels must be empty when modelAccessMode is 'all'",
        path: ["allowedModels"],
      });
    }
  });

export type ImportKeyInput = z.output<typeof importKeySchema>;
