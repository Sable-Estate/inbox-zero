"use server";

import {
  deleteOutputBody,
  restoreOutputBody,
  saveOutputFromChatBody,
} from "@/utils/actions/outputs.validation";
import { actionClient } from "@/utils/actions/safe-action";
import { SafeError } from "@/utils/error";
import {
  deleteSavedOutput,
  restoreSavedOutput,
} from "@/utils/outputs/delete-output";
import { saveOutputFromChatMessage } from "@/utils/outputs/save-output-from-chat";

export const saveOutputFromChatAction = actionClient
  .metadata({ name: "saveOutputFromChat" })
  .inputSchema(saveOutputFromChatBody)
  .action(
    async ({ ctx: { userId, emailAccountId }, parsedInput: { messageId } }) =>
      saveOutputFromChatMessage({ userId, emailAccountId, messageId }),
  );

export const deleteOutputAction = actionClient
  .metadata({ name: "deleteOutput" })
  .inputSchema(deleteOutputBody)
  .action(async ({ ctx: { userId }, parsedInput: { outputId } }) => {
    const deleted = await deleteSavedOutput({ userId, outputId });
    if (!deleted) throw new SafeError("Output not found.");
    return { success: true };
  });

export const restoreOutputAction = actionClient
  .metadata({ name: "restoreOutput" })
  .inputSchema(restoreOutputBody)
  .action(async ({ ctx: { userId }, parsedInput: { outputId } }) => {
    const restored = await restoreSavedOutput({ userId, outputId });
    if (!restored) throw new SafeError("Output not found.");
    return { success: true };
  });
