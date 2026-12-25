"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { saveOutputFromChatMessage } from "@/utils/outputs/save-output-from-chat";
import { saveOutputFromChatActionBody } from "./outputs.validation";

export const saveOutputFromChatAction = actionClient
  .metadata({ name: "saveOutputFromChat" })
  .inputSchema(saveOutputFromChatActionBody)
  .action(
    async ({ ctx: { userId, emailAccountId }, parsedInput: { messageId } }) =>
      saveOutputFromChatMessage({ userId, emailAccountId, messageId }),
  );
