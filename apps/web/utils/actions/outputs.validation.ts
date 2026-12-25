import { z } from "zod";

export const saveOutputFromChatActionBody = z.object({
  messageId: z.string().trim().min(1),
});

export const deleteOutputActionBody = z.object({
  outputId: z.string().trim().min(1),
});

export const restoreOutputActionBody = deleteOutputActionBody;
