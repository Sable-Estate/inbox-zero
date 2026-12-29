import { z } from "zod";

export const saveOutputInputShape = {
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("A short title for the saved answer."),
  text: z
    .string()
    .trim()
    .min(1)
    .max(100_000)
    .describe("The answer's full text, as plain text."),
  sources: z
    .array(
      z.object({
        kind: z
          .enum(["email", "chat", "file"])
          .describe("What this source is."),
        emailAccountId: z
          .string()
          .optional()
          .describe(
            "Required for an email source: the account id from list_email_accounts, search_everything or read_thread.",
          ),
        messageId: z
          .string()
          .optional()
          .describe(
            "Required for an email source: a message id from search_everything or read_thread.",
          ),
        conversationId: z
          .string()
          .optional()
          .describe(
            "Required for a chat source: the conversation id from search_everything.",
          ),
        fileId: z
          .string()
          .optional()
          .describe(
            "Required for a file source: the file id from search_everything.",
          ),
      }),
    )
    .max(20)
    .optional()
    .describe(
      "Up to 20 sources this answer is based on, each with the ids search_everything or read_thread returned. Omit for an answer with no sources.",
    ),
};
