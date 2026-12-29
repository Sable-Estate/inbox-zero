import { z } from "zod";

export const finishWaitingBody = z.object({
  threadId: z.string().min(1),
});

export const undoFinishWaitingBody = z.object({
  threadId: z.string().min(1),
  /** The email the row was about when it was finished. */
  messageId: z.string().min(1),
  changes: z
    .array(
      z.object({
        id: z.string().min(1),
        /** Set when finishing filled `followUpAppliedAt`, with the value it got. */
        followUpAppliedAt: z.string().datetime().nullable(),
      }),
    )
    .max(100),
});

export const followUpBody = z.object({
  threadId: z.string().min(1),
});

export const followUpTextBody = z.object({
  threadId: z.string().min(1),
  messageId: z.string().min(1),
});
