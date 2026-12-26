import { z } from "zod";
import { MAX_WORDS, workflowContentSchema } from "@/utils/workflows/body";

const id = z.string().trim().min(1).max(200);
const requestId = z.string().trim().min(1).max(100);

export const saveWorkflowBody = z.object({
  id: id.optional(),
  from: z.number().int().min(1).optional(),
  content: workflowContentSchema,
  requestId,
  confirm: z.boolean().optional(),
});

export const restoreWorkflowBody = z.object({
  id,
  version: z.number().int().min(1),
  from: z.number().int().min(1),
});

export const switchWorkflowBody = z.object({ id, on: z.boolean() });
export const confirmWorkflowBody = z.object({
  id,
  outgoingHash: z.string().trim().min(1).max(200),
});
export const shareWorkflowBody = z.object({ id, shared: z.boolean() });
export const workflowIdBody = z.object({ id });
export const removeWorkflowBody = z.object({
  id,
  ifVersion: z.number().int().positive().optional(),
});
export const copyWorkflowBody = z.object({
  id,
  requestId,
  name: z.string().trim().min(1).max(200),
});

const timeZone = z.string().trim().min(1).max(100);
export const draftFromWordsBody = z.object({
  words: z.string().trim().min(1).max(MAX_WORDS),
  timeZone,
});
export const draftFromRuleBody = z.object({ ruleId: id, timeZone });
export const draftFromOutputBody = z.object({ outputId: id, timeZone });

export const startRunBody = z.object({ id, clickId: z.string().uuid() });
export const undoSendBody = z.object({ runId: id, stepId: id });
