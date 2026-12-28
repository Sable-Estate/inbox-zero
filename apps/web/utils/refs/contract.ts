import { z } from "zod";

// The engine's short id: 7 characters, upper case, no I, L, O or U.
export const refIdSchema = z
  .string()
  .regex(/^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{7}$/);

export const refKindSchema = z.enum([
  "draft",
  "scheduled_send",
  "output",
  "workflow",
  "workflow_run",
  "rule",
  "file",
]);

const targetIdSchema = z.string().min(1).max(1000);
const titleSchema = z.string().min(1).max(200);
const subjectIdSchema = z.string().min(1).max(256);

export const refsCreateRequestSchema = z.object({
  items: z
    .array(
      z.object({
        kind: refKindSchema,
        target_id: targetIdSchema,
        title: titleSchema.optional(),
        subject_id: subjectIdSchema.optional(),
      }),
    )
    .min(1)
    .max(50),
});
export type RefsCreateRequest = z.infer<typeof refsCreateRequestSchema>;

export const engineRefSchema = z.object({
  ref: refIdSchema,
  kind: refKindSchema,
  target_id: targetIdSchema,
  title: titleSchema.nullable(),
  subject_id: subjectIdSchema.nullable(),
  created_at: z.string().datetime(),
});
export type EngineRef = z.infer<typeof engineRefSchema>;

export const refsCreateResponseSchema = z.object({
  refs: z.array(engineRefSchema).min(1).max(50),
});
export type RefsCreateResponse = z.infer<typeof refsCreateResponseSchema>;

// The kinds this app stores ids for.
export type StoredRefKind = "output" | "rule";
