import { z } from "zod";
import { createEmailProvider } from "@/utils/email/provider";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { textToHtmlParagraphs } from "@/utils/string";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { formatReplySubject } from "@/utils/email/subject";
import { forwardEmailSubject } from "@/utils/gmail/forward";
import type { Logger } from "@/utils/logger";
import type { ParsedMessage } from "@/utils/types";

const SEARCH_INBOX_MAX_RESULTS = 20;
const READ_THREAD_MAX_MESSAGES = 20;
const READ_MESSAGE_MAX_LENGTH = 4000;

export const mcpAccountSelectorShape = {
  emailAccountId: z.string().optional(),
  emailAddress: z.string().email().optional(),
};

export const searchInboxInputShape = {
  ...mcpAccountSelectorShape,
  query: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Search query using the mailbox provider's search syntax (Gmail or Outlook).",
    ),
  maxResults: z.number().int().min(1).max(SEARCH_INBOX_MAX_RESULTS).optional(),
  pageToken: z.string().optional(),
};

export const readThreadInputShape = {
  ...mcpAccountSelectorShape,
  threadId: z.string().trim().min(1).describe("Thread ID from search_inbox."),
  maxMessages: z.number().int().min(1).max(READ_THREAD_MAX_MESSAGES).optional(),
};

export const createDraftInputShape = {
  ...mcpAccountSelectorShape,
  to: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Recipient email address or comma-separated addresses. Required for a new email and for forwardMessageId; for a reply it is filled in from the original message.",
    ),
  subject: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .optional()
    .describe(
      'Required for a new email. For a reply ("Re: ...") or forward ("Fwd: ...") it is built from the original when omitted.',
    ),
  body: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Draft body. Plain text is converted to HTML. For a reply or forward this is only your new text; the original message is quoted below it automatically. This creates a mailbox draft and does not send.",
    ),
  cc: z.string().trim().min(1).optional().describe("Cc addresses."),
  bcc: z.string().trim().min(1).optional().describe("Bcc addresses."),
  replyToMessageId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Message ID (from search_inbox or read_thread) to reply to. The draft stays in that thread, goes to its sender and quotes the original with its images.",
    ),
  replyAll: z
    .boolean()
    .optional()
    .describe(
      "With replyToMessageId: also address every To and Cc recipient of the original, except this mailbox.",
    ),
  forwardMessageId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Message ID to forward. Needs `to`. The draft carries the original body, images and attachments. Cannot be combined with replyToMessageId.",
    ),
};

export async function searchInboxForMcp({
  userId,
  query,
  maxResults,
  pageToken,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  query: string;
  maxResults?: number;
  pageToken?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const searchResult = await emailProvider.searchMessages({
    query,
    maxResults: maxResults ?? 10,
    pageToken,
  });

  return {
    emailAccount,
    query,
    nextPageToken: searchResult.nextPageToken,
    hasMore: Boolean(searchResult.nextPageToken),
    messages: searchResult.messages.map(toSearchResultMessage),
  };
}

export async function readThreadForMcp({
  userId,
  threadId,
  maxMessages,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  threadId: string;
  maxMessages?: number;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const messages = await emailProvider.getThreadMessages(threadId);
  const limit = maxMessages ?? 10;
  const selected = messages.slice(-limit);

  return {
    emailAccount,
    threadId,
    truncated: messages.length > selected.length,
    messages: selected.map(toThreadMessage),
  };
}

export async function createDraftForMcp({
  userId,
  to,
  subject,
  body,
  cc,
  bcc,
  replyToMessageId,
  replyAll,
  forwardMessageId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  to?: string;
  subject?: string;
  body: string;
  cc?: string;
  bcc?: string;
  replyToMessageId?: string;
  replyAll?: boolean;
  forwardMessageId?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  if (replyToMessageId && forwardMessageId)
    throw new Error(
      "Use either replyToMessageId or forwardMessageId, not both.",
    );
  if (replyAll && !replyToMessageId)
    throw new Error("replyAll needs replyToMessageId.");
  const sourceId = replyToMessageId ?? forwardMessageId;
  if (!sourceId && (!to || !subject))
    throw new Error("A new email needs to and subject.");
  if (forwardMessageId && !to) throw new Error("A forward needs to.");

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });

  let draftParams: Parameters<typeof emailProvider.createDraft>[0];
  if (sourceId) {
    // Looked up through this account's mailbox, so another user's message
    // cannot be found.
    const original = await emailProvider.getMessage(sourceId);
    draftParams = replyToMessageId
      ? {
          ...replyRecipients({
            original,
            replyAll: Boolean(replyAll),
            ownAddress: emailAccount.email,
            to,
            cc,
          }),
          bcc,
          subject: subject ?? formatReplySubject(original.headers.subject),
          messageHtml: bodyToHtml(body),
          replyToMessageId,
          quoteSource: true,
        }
      : {
          to: to ?? "",
          cc,
          bcc,
          subject: subject ?? forwardEmailSubject(original.headers.subject),
          messageHtml: bodyToHtml(body),
          forwardedMessageId: forwardMessageId,
          quoteSource: true,
        };
  } else {
    draftParams = {
      to: to ?? "",
      subject: subject ?? "",
      messageHtml: bodyToHtml(body),
      ...(cc ? { cc } : {}),
      ...(bcc ? { bcc } : {}),
    };
  }

  const draft = await emailProvider.createDraft(draftParams);
  if (!draft.id) {
    throw new Error("Mailbox draft could not be created.");
  }

  return {
    emailAccount,
    draftId: draft.id,
    to: draftParams.to,
    ...(draftParams.cc ? { cc: draftParams.cc } : {}),
    subject: draftParams.subject,
    sent: false,
  };
}

function replyRecipients({
  original,
  replyAll,
  ownAddress,
  to,
  cc,
}: {
  original: ParsedMessage;
  replyAll: boolean;
  ownAddress: string;
  to?: string;
  cc?: string;
}) {
  const sender = original.headers["reply-to"] || original.headers.from;
  const primary = to || sender;
  if (!replyAll) return { to: primary, cc };

  const seen = new Set([ownAddress.toLowerCase()]);
  const keep = (list: string[]) =>
    list.filter((entry) => {
      const address = extractEmailAddress(entry).trim().toLowerCase();
      if (!address || seen.has(address)) return false;
      seen.add(address);
      return true;
    });
  const toList = keep(splitRecipientList(primary));
  const ccList = keep([
    ...splitRecipientList(original.headers.to ?? ""),
    ...splitRecipientList(original.headers.cc ?? ""),
    ...splitRecipientList(cc ?? ""),
  ]);
  return {
    to: toList.join(", "),
    cc: ccList.length ? ccList.join(", ") : undefined,
  };
}

function toSearchResultMessage(message: ParsedMessage) {
  return {
    messageId: message.id,
    threadId: message.threadId,
    subject: message.subject,
    from: message.headers.from,
    to: message.headers.to,
    date: message.date,
    snippet: message.snippet,
  };
}

function toThreadMessage(message: ParsedMessage) {
  const email = getEmailForLLM(message, { maxLength: READ_MESSAGE_MAX_LENGTH });
  return {
    messageId: message.id,
    threadId: message.threadId,
    from: email.from,
    to: email.to,
    cc: email.cc,
    subject: email.subject,
    date: email.date?.toISOString() ?? message.date,
    content: email.content,
    attachments: email.attachments,
  };
}

function bodyToHtml(body: string) {
  if (/<[a-z][\s\S]*>/i.test(body)) return body;
  return textToHtmlParagraphs(body);
}
