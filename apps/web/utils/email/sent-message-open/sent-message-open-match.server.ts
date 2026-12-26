import "server-only";
import prisma from "@/utils/prisma";
import { env } from "@/env";
import { internalDateToDate } from "@/utils/date";
import { isDuplicateError } from "@/utils/prisma-helpers";
import type { Logger } from "@/utils/logger";
import type { ParsedMessage } from "@/utils/types";
import { extractSentMessageOpenTokens } from "./sent-message-open";
import { isSentMessageOpenTokenOfMailbox } from "./sent-message-open.server";
import { isSentMessageOpenTrackingOn } from "./sent-message-open-tracking";

/**
 * Ties a message written in the mail app itself to the picture an add-in put
 * into it. Only the new token of this mailbox counts: older ones are quoted
 * text, strangers' tokens prove nothing, and with several new ones nothing is
 * guessed. Never throws and is safe to run twice for the same message.
 */
export async function matchSentMessageOpen({
  emailAccountId,
  message,
  logger,
}: {
  emailAccountId: string;
  message: Pick<
    ParsedMessage,
    "id" | "threadId" | "internalDate" | "headers" | "textHtml"
  >;
  logger: Logger;
}) {
  try {
    const ownTokens = extractSentMessageOpenTokens(
      message.textHtml,
      new URL(env.NEXT_PUBLIC_BASE_URL).origin,
    ).filter((token) => isSentMessageOpenTokenOfMailbox(token, emailAccountId));
    if (ownTokens.length === 0) return;

    const account = await prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: {
        sentMessageOpenTrackingChoice: true,
        user: { select: { email: true } },
      },
    });
    if (
      !account ||
      !isSentMessageOpenTrackingOn({
        chosen: account.sentMessageOpenTrackingChoice,
        userEmail: account.user?.email,
      })
    ) {
      return;
    }

    const known = await prisma.sentMessageOpen.findMany({
      where: { token: { in: ownTokens } },
      select: { token: true },
    });
    const knownTokens = new Set(known.map((row) => row.token));
    const unclaimed = ownTokens.filter((token) => !knownTokens.has(token));
    if (unclaimed.length !== 1) {
      if (unclaimed.length > 1) {
        logger.info("Several new read-status pictures, none matched", {
          count: unclaimed.length,
        });
      }
      return;
    }

    await prisma.sentMessageOpen.create({
      data: {
        token: unclaimed[0],
        emailAccountId,
        messageId: message.id,
        threadId: message.threadId || undefined,
        createdAt: getMessageDate(message),
      },
    });
  } catch (error) {
    if (isDuplicateError(error)) return;
    logger.error("Failed to match a read-status picture", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

function getMessageDate(
  message: Pick<ParsedMessage, "internalDate" | "headers">,
) {
  const internal = internalDateToDate(message.internalDate, {
    fallbackToNow: false,
  });
  if (!Number.isNaN(internal.getTime())) return internal;
  const header = new Date(message.headers.date);
  return Number.isNaN(header.getTime()) ? new Date() : header;
}
