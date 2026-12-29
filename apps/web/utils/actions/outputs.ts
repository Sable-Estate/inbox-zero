"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { SafeError } from "@/utils/error";
import {
  deleteSavedOutput,
  restoreSavedOutput,
} from "@/utils/outputs/delete-output";
import { saveOutputFromChatMessage } from "@/utils/outputs/save-output-from-chat";
import {
  deleteOutputActionBody,
  restoreOutputActionBody,
  saveOutputFromChatActionBody,
} from "./outputs.validation";

export const saveOutputFromChatAction = actionClient
  .metadata({ name: "saveOutputFromChat" })
  .inputSchema(saveOutputFromChatActionBody)
  .action(
    async ({ ctx: { userId, emailAccountId }, parsedInput: { messageId } }) =>
      saveOutputFromChatMessage({ userId, emailAccountId, messageId }),
  );

export const deleteOutputAction = actionClient
  .metadata({ name: "deleteOutput" })
  .inputSchema(deleteOutputActionBody)
  .action(async ({ ctx: { userId }, parsedInput: { outputId } }) => {
    const deleted = await deleteSavedOutput({ userId, outputId });
    if (!deleted) throw new SafeError("Output not found.");
  });

export const restoreOutputAction = actionClient
  .metadata({ name: "restoreOutput" })
  .inputSchema(restoreOutputActionBody)
  .action(async ({ ctx: { userId }, parsedInput: { outputId } }) => {
    const restored = await restoreSavedOutput({ userId, outputId });
    if (!restored) throw new SafeError("Output not found.");
  });
