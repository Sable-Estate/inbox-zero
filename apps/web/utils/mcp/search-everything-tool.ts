import { z } from "zod";
import type { Logger } from "@/utils/logger";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { isFullSearchDate } from "@/utils/search/search-words";
import {
  type SearchSourceKind,
  SearchValidationError,
  searchEverything,
} from "@/utils/search/search-everything";

const SEARCH_EVERYTHING_MAX_LIMIT = 20;

export const searchEverythingInputShape = {
  text: z
    .string()
    .optional()
    .describe(
      'Words to find across mail, chats, files and calendar events. Wrap the whole text in double quotes (e.g. "harbor lease") for an exact phrase; otherwise every word is searched literally in any order.',
    ),
  person: z
    .string()
    .optional()
    .describe(
      "Person to match (email address or name) across senders, recipients and chat participants.",
    ),
  from: z
    .string()
    .refine((value) => value === "" || isFullSearchDate(value), {
      message: "Must be a full day or full time (ISO 8601)",
    })
    .optional()
    .describe(
      "Only items on or after this ISO 8601 date (date-only values start at 00:00 UTC).",
    ),
  to: z
    .string()
    .refine((value) => value === "" || isFullSearchDate(value), {
      message: "Must be a full day or full time (ISO 8601)",
    })
    .optional()
    .describe(
      "Only items on or before this ISO 8601 date; a date without a time includes the whole UTC day, and a value with a time is used as given.",
    ),
  sources: z
    .array(z.enum(["mail", "chats", "files", "events"]))
    .optional()
    .describe(
      "Which sources to search. Defaults to all four: mail, chats, files and calendar events. Events come only from the index, so with the index off they are not searched.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(SEARCH_EVERYTHING_MAX_LIMIT)
    .optional()
    .describe("Maximum results per source (default 10, max 20)."),
  thread: z
    .string()
    .optional()
    .describe(
      "Whole conversation: a thread or message id exactly as written (with < >). Asks the index alone across the person's mailboxes; other criteria are ignored.",
    ),
};

export async function searchEverythingForMcp({
  userId,
  text,
  person,
  from,
  to,
  sources,
  limit,
  thread,
  logger,
}: {
  userId: string;
  text?: string;
  person?: string;
  from?: string;
  to?: string;
  sources?: SearchSourceKind[];
  limit?: number;
  thread?: string;
  logger: Logger;
}) {
  try {
    const result = await searchEverything({
      userId,
      text,
      person,
      from,
      to,
      sources,
      limit,
      thread,
      logger,
      createProvider: (input) =>
        createMcpEmailProvider(input, { maxBusyWaitMs: 0 }),
    });

    return {
      items: result.items,
      sources: result.sources,
      totals: result.totals,
    };
  } catch (error) {
    if (error instanceof SearchValidationError) {
      throw error;
    }
    logger.warn("Search everything tool failed", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    throw new Error("Search isn't available right now.");
  }
}
