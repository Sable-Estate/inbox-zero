import { z } from "zod";
import { readableText } from "@/utils/ai/readable-text";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  searchChatMessages,
  type ChatReadSourceFilter,
} from "@/utils/messaging/chat-read/store";

const SEARCH_CHATS_MAX_RESULTS = 50;

export const searchChatsInputShape = {
  ...mcpAccountSelectorShape,
  source: z
    .enum(["SLACK", "TEAMS", "ALL"])
    .optional()
    .describe(
      "Which connected chat service to search. Defaults to ALL, meaning every chat connection the signed-in person has opted into.",
    ),
  person: z
    .string()
    .optional()
    .describe(
      "Match the sender's display name or provider user id, case-insensitively.",
    ),
  text: z
    .string()
    .optional()
    .describe("Case-insensitive substring to find in message text."),
  from: z
    .string()
    .optional()
    .describe("Only messages sent at or after this ISO 8601 date."),
  to: z
    .string()
    .optional()
    .describe("Only messages sent at or before this ISO 8601 date."),
  maxResults: z.number().int().min(1).max(SEARCH_CHATS_MAX_RESULTS).optional(),
};

/**
 * Reads the signed-in person's own synced Slack conversations and Teams chats.
 * Read-only: it never posts, edits, reacts to or deletes anything, and it only
 * ever queries through the caller's `emailAccountId`, so another person's
 * messages are unreachable.
 */
export async function searchChatsForMcp(input: {
  userId: string;
  source?: ChatReadSourceFilter;
  person?: string;
  text?: string;
  from?: string;
  to?: string;
  maxResults?: number;
  emailAccountId?: string;
  emailAddress?: string;
}): Promise<Record<string, unknown>> {
  const account = await resolveMcpEmailAccount({
    userId: input.userId,
    emailAccountId: input.emailAccountId,
    emailAddress: input.emailAddress,
  });

  const hits = await searchChatMessages({
    emailAccountId: account.id,
    source: input.source ?? "ALL",
    person: input.person,
    text: input.text,
    from: parseDate(input.from, "from"),
    to: parseDate(input.to, "to"),
    limit: input.maxResults ?? SEARCH_CHATS_MAX_RESULTS,
  });

  return {
    emailAccountId: account.id,
    count: hits.length,
    messages: hits.map((hit) => ({
      id: hit.id,
      provider: hit.provider,
      conversationId: hit.conversationId,
      conversationName:
        hit.conversationName && readableText(hit.conversationName),
      senderName: hit.senderName && readableText(hit.senderName),
      senderId: hit.senderId,
      sentAt: hit.sentAt.toISOString(),
      text: readableText(hit.text),
      permalink: hit.permalink,
      threadId: hit.threadId,
    })),
  };
}

function parseDate(value: string | undefined, field: string): Date | undefined {
  if (!value) return;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`"${value}" is not a valid ISO 8601 date for ${field}.`);
  }
  return date;
}
