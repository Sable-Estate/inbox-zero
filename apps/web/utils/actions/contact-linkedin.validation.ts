import { z } from "zod";

export const contactLinkedinBody = z.object({
  contactId: z.string().trim().min(1).max(200),
  url: z.string().trim().min(1).max(2000),
});
export type ContactLinkedinBody = z.infer<typeof contactLinkedinBody>;

export const undoContactLinkedinBody = z.object({
  decisionId: z.string().trim().min(1).max(200),
});
