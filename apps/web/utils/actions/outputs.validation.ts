import { z } from "zod";

export const saveOutputFromChatActionBody = z.object({
  messageId: z.string().trim().min(1),
});
