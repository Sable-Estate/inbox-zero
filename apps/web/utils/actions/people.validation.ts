import { z } from "zod";

export const openItemDecisionBody = z.object({
  action: z.enum(["done", "keep", "them_waiting"]),
  thread: z.string().trim().min(1).max(1000),
  // Left out when the contact has no id: null is refused by the engine.
  contactId: z.string().trim().min(1).max(200).optional(),
});
export type OpenItemDecisionBody = z.infer<typeof openItemDecisionBody>;

export const samePersonDecisionBody = z.object({
  action: z.enum(["accept", "refuse"]),
  contactId: z.string().trim().min(1).max(200),
  otherId: z.string().trim().min(1).max(200),
});
