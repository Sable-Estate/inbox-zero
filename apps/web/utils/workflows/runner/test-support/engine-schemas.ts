import { z } from "zod";

// Written from the engine's published calls, not from our client types.
// Request bodies are closed: one unknown field fails the test.

export const startBodySchema = z.strictObject({
  run_key: z.string().min(1),
  app: z.literal("raven-elite"),
  by_hand: z.boolean().optional(),
});

export const claimBodySchema = z.strictObject({
  claim_id: z.string().min(1).max(200),
});

export const reportBodySchema = z.strictObject({
  steps: z.array(
    z.strictObject({
      id: z.string().min(1),
      status: z.enum(["done", "skipped", "failed"]),
      code: z
        .string()
        .max(100)
        .regex(/^[a-z0-9_]+$/)
        .optional(),
      item_ids: z.array(z.string()).max(200).optional(),
      output_ids: z.array(z.string()).max(200).optional(),
    }),
  ),
  finished: z.boolean().optional(),
});

const stepKinds = [
  "find",
  "ask",
  "draft",
  "save_output",
  "tag",
  "move",
  "archive",
  "delete",
  "create_event",
  "notify_me",
  "send",
  "reply",
  "forward",
  "post",
  "invite",
] as const;

export const stepSchema = z.strictObject({
  id: z.string(),
  do: z.enum(stepKinds),
  instruction: z.string(),
  source: z.string().optional(),
  connection_id: z.string().optional(),
  subject_id: z.string().optional(),
  to: z.array(z.string()).optional(),
});

const triggerSchema = z.union([
  z.strictObject({ type: z.literal("hand") }),
  z.strictObject({
    type: z.literal("schedule"),
    days: z.array(z.number().int().min(0).max(6)),
    time: z.string().regex(/^\d\d:\d\d$/),
    time_zone: z.string(),
  }),
  z.strictObject({
    type: z.literal("new_item"),
    match: z.strictObject({
      sources: z.array(z.string()).optional(),
      people: z.array(z.string()).optional(),
      words: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
      subject_id: z.string().optional(),
    }),
  }),
]);

export const workflowSchema = z.strictObject({
  id: z.string(),
  version: z.number(),
  name: z.string(),
  kind: z.enum(["rule", "workflow"]),
  trigger: triggerSchema,
  steps: z.array(stepSchema),
  app: z.string(),
  request_id: z.string().optional(),
  copied_from: z.string().nullable().optional(),
  outgoing: z.unknown(),
  outgoing_hash: z.string().nullable(),
  confirmed: z.boolean(),
  state: z.enum(["ready", "off", "needs_confirmation"]),
  missing_mailboxes: z.array(
    z.strictObject({ connection_id: z.string(), source: z.string() }),
  ),
});

const stepStatus = z.enum([
  "pending",
  "claimed",
  "uncertain",
  "done",
  "skipped",
  "failed",
]);

export const runSchema = z.strictObject({
  id: z.string(),
  workflow_id: z.string(),
  version: z.number(),
  outgoing_hash: z.string().nullable(),
  by_hand: z.boolean(),
  created_at: z.string(),
  steps: z.array(stepSchema),
  reports: z.array(reportBodySchema.shape.steps.element),
  finished: z.boolean(),
  step_states: z.array(z.strictObject({ id: z.string(), status: stepStatus })),
});

export const startAnswerSchema = z.strictObject({
  go: z.boolean(),
  repeated: z.boolean(),
  run_id: z.string().nullable(),
  version: z.number().optional(),
  steps: z.array(stepSchema).optional(),
  may_send: z.literal(false),
  run: runSchema.optional(),
  status: z.string().optional(),
});

export const claimAnswerSchema = z.strictObject({
  run_id: z.string(),
  step_id: z.string(),
  claim_id: z.string(),
  expires_at: z.string(),
  status: stepStatus,
  may_send: z.boolean(),
});

export const reportAnswerSchema = z.strictObject({
  run: runSchema,
  may_send: z.literal(false),
});

export const listAnswerSchema = z.strictObject({
  workflows: z.array(workflowSchema),
  count: z.number(),
});
