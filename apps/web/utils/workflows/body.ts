import { z } from "zod";

export const WORKFLOW_APP = "raven-elite";
export const MAX_TEXT = 2000;
export const MAX_STEPS = 100;
export const MAX_RECIPIENTS = 200;
export const MAX_WORDS = 4000;
export const MAX_OUTPUT_TEXT = 20_000;

const OUTGOING_KINDS = ["send", "reply", "forward", "post", "invite"];
const ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const RECIPIENT_WORDS = ["sender", "thread", "me", "channel"] as const;

export function isAddress(value: string) {
  return ADDRESS.test(value);
}

export function isOutgoing(kind: string) {
  return OUTGOING_KINDS.includes(kind);
}

const text = z.string().max(MAX_TEXT);
const textList = z.array(text.min(1)).max(200);

const triggerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hand") }),
  z.object({
    type: z.literal("schedule"),
    days: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, "A day twice"),
    time: z.string().regex(TIME),
    time_zone: z.string().min(1).max(100),
  }),
  z.object({
    type: z.literal("new_item"),
    match: z.object({
      sources: textList.optional(),
      people: textList.optional(),
      words: textList.optional(),
      tags: textList.optional(),
      subject_id: text.min(1).optional(),
    }),
  }),
]);

const stepSchema = z.object({
  id: z.string().min(1).max(100),
  do: z.enum([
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
  ]),
  instruction: text,
  source: z.string().min(1).max(100).optional(),
  connection_id: z.string().min(1).max(200).optional(),
  subject_id: text.min(1).optional(),
  to: z.array(text.min(1)).min(1).max(MAX_RECIPIENTS).optional(),
});

// What a person may save: the closed shape the engine takes, plus the rules
// only the editor can hold to (who gets it, ids that are unique).
export const workflowContentSchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_TEXT),
    kind: z.enum(["rule", "workflow"]),
    trigger: triggerSchema,
    steps: z.array(stepSchema).min(1).max(MAX_STEPS),
  })
  .superRefine((content, ctx) => {
    const ids = new Set<string>();
    for (const [index, step] of content.steps.entries()) {
      if (ids.has(step.id))
        ctx.addIssue({ code: "custom", message: "Duplicate step id" });
      ids.add(step.id);
      // Post and invite steps are only kept as they are; they have no words.
      if (!step.instruction && step.do !== "post" && step.do !== "invite")
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "instruction"],
          message: "Words are needed",
        });
      if (isOutgoing(step.do) !== (step.to !== undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "to"],
          message: "Recipients belong to sending steps only",
        });
      }
      if (step.connection_id && !step.source)
        ctx.addIssue({ code: "custom", message: "A mailbox needs its app" });
      for (const to of step.to ?? []) {
        const known = (RECIPIENT_WORDS as readonly string[]).includes(to);
        if (!known && !isAddress(to))
          ctx.addIssue({ code: "custom", message: "Not an address" });
        if (
          (to === "sender" || to === "thread") &&
          content.trigger.type !== "new_item"
        )
          ctx.addIssue({ code: "custom", message: "Needs a new item" });
      }
    }
  });

export type WorkflowContent = z.infer<typeof workflowContentSchema>;
export type WorkflowContentStep = WorkflowContent["steps"][number];
