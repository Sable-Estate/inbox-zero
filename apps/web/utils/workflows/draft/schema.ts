import { z } from "zod";

export const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

// The steps a person can pick; post and invite can't be done yet.
export const OFFERED_STEPS = [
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
] as const;

// Flat on purpose: it has to work with every model provider.
export const draftAnswerSchema = z.object({
  name: z.string(),
  start: z.enum(["by_hand", "schedule", "new_item"]),
  weekdays: z.array(z.enum(WEEKDAYS)),
  time: z.string(),
  from_people: z.array(z.string()),
  words: z.array(z.string()),
  apps: z.array(z.string()),
  tags: z.array(z.string()),
  steps: z.array(
    z.object({
      do: z.enum(OFFERED_STEPS),
      instruction: z.string(),
      to: z.array(z.string()),
    }),
  ),
});

export type DraftAnswer = z.infer<typeof draftAnswerSchema>;
