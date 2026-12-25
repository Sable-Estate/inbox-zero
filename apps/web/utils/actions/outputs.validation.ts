import { z } from "zod";

export const saveOutputFromChatBody = z.object({
  messageId: z.string().min(1),
});
export type SaveOutputFromChatBody = z.infer<typeof saveOutputFromChatBody>;

export const deleteOutputBody = z.object({ outputId: z.string().min(1) });
export type DeleteOutputBody = z.infer<typeof deleteOutputBody>;

export const restoreOutputBody = z.object({ outputId: z.string().min(1) });
export type RestoreOutputBody = z.infer<typeof restoreOutputBody>;
