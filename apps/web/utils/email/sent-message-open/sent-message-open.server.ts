import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import prisma from "@/utils/prisma";
import { sendComposeDraft } from "@/utils/email/compose-draft";
import { env } from "@/env";
import { toAbsoluteUrl } from "@/utils/branding";
import { secureCompareBuffers } from "@/utils/crypto-compare";
import { isDuplicateError } from "@/utils/prisma-helpers";
import { SafeError } from "@/utils/error";
import { createScopedLogger, type Logger } from "@/utils/logger";
import { tieSentFileLinks } from "@/utils/email/sent-file-link/sent-file-link.server";
import type { EmailProvider } from "@/utils/email/types";
import type { SendEmailBody } from "@/utils/types/mail";
import {
  appendSentMessageOpenPixel,
  classifySentMessageOpenLoad,
  isMachineSentMessageOpenLoad,
  isSentMessageOpenToken,
  sentMessageOpenPath,
  stripSentMessageOpenPixels,
} from "./sent-message-open";
import { isSentMessageOpenTrackingOn } from "./sent-message-open-tracking";

const recordLogger = createScopedLogger("sent-message-open");

const SENT_MESSAGE_OPEN_TOKEN_PAYLOAD_BYTES = 18;
const SENT_MESSAGE_OPEN_TOKEN_MAC_BYTES = 6;
const SENT_MESSAGE_OPEN_TOKEN_RANDOM_BYTES = 10;
const SENT_MESSAGE_OPEN_TOKEN_MAILBOX_BYTES = 8;
const SENT_MESSAGE_OPEN_MAILBOX_LABEL = "sent-message-open-mailbox-v1";

/**
 * The first 10 bytes are random, the next 8 tie the token to its mailbox, so a
 * sent mail proves whose token it carries without a row saved while writing.
 */
export function createSentMessageOpenToken(emailAccountId: string) {
  const random = randomBytes(SENT_MESSAGE_OPEN_TOKEN_RANDOM_BYTES);
  const payload = Buffer.concat([
    random,
    sentMessageOpenTokenMailboxTag(random, emailAccountId),
  ]);
  return Buffer.concat([payload, sentMessageOpenTokenMac(payload)]).toString(
    "base64url",
  );
}

export function isAuthenticSentMessageOpenToken(token: string) {
  return decodeAuthenticToken(token) !== null;
}

export function isSentMessageOpenTokenOfMailbox(
  token: string,
  emailAccountId: string,
) {
  const payload = decodeAuthenticToken(token);
  if (!payload) return false;
  const random = payload.subarray(0, SENT_MESSAGE_OPEN_TOKEN_RANDOM_BYTES);
  const tag = payload.subarray(SENT_MESSAGE_OPEN_TOKEN_RANDOM_BYTES);
  return secureCompareBuffers(
    tag,
    sentMessageOpenTokenMailboxTag(random, emailAccountId),
  );
}

export async function withSentMessageOpenTracking({
  emailAccountId,
  threadId,
  email,
  logger,
}: {
  emailAccountId: string;
  threadId?: string | null;
  email: SendEmailBody;
  logger: Logger;
}): Promise<{ email: SendEmailBody; token: string | null }> {
  const tracked = await trackSentMessageHtml({
    emailAccountId,
    threadId,
    html: email.messageHtml,
    logger,
  });
  return {
    email: { ...email, messageHtml: tracked.html },
    token: tracked.token,
  };
}

/**
 * The finished HTML of an outgoing email with the tracking picture added, and
 * the token of the row that was stored for it. An older picture of ours in the
 * HTML (a quote) is removed first. Without the switch, or when storing fails,
 * the HTML comes back without a picture and the token is null.
 */
export async function trackSentMessageHtml({
  emailAccountId,
  threadId,
  html: originalHtml,
  logger,
}: {
  emailAccountId: string;
  threadId?: string | null;
  html: string;
  logger: Logger;
}): Promise<{ html: string; token: string | null }> {
  const messageHtml = stripSentMessageOpenPixels(originalHtml);
  let account: {
    sentMessageOpenTrackingChoice: boolean | null;
    user: { email: string };
  } | null = null;
  try {
    account = await prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: {
        sentMessageOpenTrackingChoice: true,
        user: { select: { email: true } },
      },
    });
  } catch (error) {
    logger.error("Failed to read sent-message open tracking setting", {
      error,
    });
    return { html: messageHtml, token: null };
  }
  if (
    !account ||
    !isSentMessageOpenTrackingOn({
      chosen: account.sentMessageOpenTrackingChoice,
      userEmail: account.user?.email,
    })
  ) {
    return { html: messageHtml, token: null };
  }

  const token = createSentMessageOpenToken(emailAccountId);
  if (!isSentMessageOpenToken(token)) {
    logger.error("Generated an invalid sent-message open token");
    return { html: messageHtml, token: null };
  }

  try {
    await prisma.sentMessageOpen.create({
      data: {
        token,
        emailAccountId,
        threadId: threadId || undefined,
      },
    });
  } catch (error) {
    logger.error("Failed to create sent-message open tracking", { error });
    return { html: messageHtml, token: null };
  }

  return {
    html: appendSentMessageOpenPixel(
      messageHtml,
      toAbsoluteUrl(sentMessageOpenPath(token)),
    ),
    token,
  };
}

/**
 * After the provider accepted an email: counts the scan window from now and ties
 * the email to its row and file links. Never throws, so a confirmed send stays
 * confirmed.
 */
export async function finishTrackedSend({
  token,
  sentAt = new Date(),
  messageId,
  threadId,
  html,
  logger,
}: {
  token: string | null;
  /** When the provider accepted the email. */
  sentAt?: Date;
  messageId?: string | null;
  threadId?: string | null;
  html?: string;
  logger: Logger;
}) {
  try {
    await Promise.all([
      markSentMessageOpenSent({ token, sentAt, logger }),
      associateSentMessageOpen({ token, messageId, threadId, html, logger }),
    ]);
  } catch (error) {
    logger.error("Failed to finish sent-message open tracking", { error });
  }
}

/**
 * True only for a failure that came before the provider accepted the email. A
 * timeout or a dropped connection may still have sent it, and its picture
 * must keep working then.
 */
export function isKnownNotSent(error: unknown) {
  if (error instanceof SafeError) return true;
  const status =
    (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
    (error as { status?: unknown } | null)?.status;
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408
  );
}

/** Removes the row of an email the provider did not accept. Never throws. */
export async function discardUnsentMessageOpen({
  token,
  logger,
}: {
  token: string | null;
  logger: Logger;
}) {
  if (!token) return;
  try {
    await prisma.sentMessageOpen.deleteMany({ where: { token } });
  } catch (error) {
    logger.error("Failed to remove tracking of an email that was not sent", {
      error,
    });
  }
}

export async function associateSentMessageOpen({
  token,
  messageId,
  threadId,
  html,
  logger,
}: {
  token: string | null;
  messageId?: string | null;
  threadId?: string | null;
  /** The HTML that was sent; its file links are tied to this email. */
  html?: string;
  logger: Logger;
}) {
  if (!token || !messageId) return;
  try {
    await prisma.sentMessageOpen.update({
      where: { token },
      data: {
        messageId,
        ...(threadId ? { threadId } : {}),
      },
    });
  } catch (error) {
    if (isDuplicateError(error, ["emailAccountId", "messageId"])) {
      logger.warn("Sent-message open already associated with this message");
      return;
    }
    logger.error("Failed to associate sent-message open tracking", { error });
    return;
  }
  if (html)
    await tieSentFileLinks({ html, sentMessageOpenToken: token, logger });
}

export async function recordSentMessageOpen(
  token: string,
  load: { method: string; userAgent: string | null; loadedAt: Date },
) {
  // Runs after the response and is not worth an error report: the load carries
  // a stranger's user agent and address, and the picture must not depend on it.
  try {
    if (!isAuthenticSentMessageOpenToken(token)) return;
    if (!isMachineSentMessageOpenLoad(load)) {
      const row = await prisma.sentMessageOpen.findUnique({
        where: { token },
        select: { createdAt: true, sentAt: true },
      });
      if (!row) return;
      const kind = classifySentMessageOpenLoad({ ...load, ...row });
      if (kind === "person") {
        await recordPersonLoad(token, load.loadedAt);
        return;
      }
    }
    await prisma.sentMessageOpen.updateMany({
      where: { token, firstOpenedAt: null, autoLoadedAt: null },
      data: { autoLoadedAt: load.loadedAt },
    });
  } catch (error) {
    // Only the error: the load is a stranger's and is never written down.
    recordLogger.warn("Failed to record a load of the tracking picture", {
      error,
    });
  }
}

export async function sendHtmlEmailWithOpenTracking({
  emailAccountId,
  threadId,
  email,
  emailProvider,
  logger,
  beforeSend,
  onAccepted,
  resolveMessageId,
}: {
  emailAccountId: string;
  threadId?: string | null;
  email: SendEmailBody;
  emailProvider: EmailProvider;
  logger: Logger;
  /** Runs directly before the provider is asked to send. */
  beforeSend?: () => Promise<void>;
  /**
   * Runs once, directly after the provider accepted the email: at the yes for
   * a provider with steps after it (IMAP files a copy). Its failure is ignored.
   */
  onAccepted?: (
    result: Awaited<ReturnType<EmailProvider["sendEmailWithHtml"]>>,
  ) => Promise<void>;
  /** Finds the message id when the provider did not give one. Its failure is ignored. */
  resolveMessageId?: (
    result: Awaited<ReturnType<EmailProvider["sendEmailWithHtml"]>>,
  ) => Promise<string | null | undefined>;
}) {
  let acceptedRun: Promise<void> | undefined;
  const accepted = (
    sent: Awaited<ReturnType<EmailProvider["sendEmailWithHtml"]>>,
  ) => {
    acceptedRun ??= (onAccepted?.(sent) ?? Promise.resolve()).catch((error) => {
      logger.error("Failed to record an accepted send", { error });
    });
    return acceptedRun;
  };
  if (email.sendFrom)
    throw new SafeError(
      "Sending from another mailbox needs a durable send. Nothing was sent.",
    );
  const prepared = await withSentMessageOpenTracking({
    emailAccountId,
    threadId: threadId ?? email.replyToEmail?.threadId,
    email,
    logger,
  });
  let result: Awaited<ReturnType<EmailProvider["sendEmailWithHtml"]>>;
  try {
    if (email.providerDraftId) {
      result = await sendComposeDraft({
        draftId: email.providerDraftId,
        provider: emailProvider,
        email: prepared.email,
        beforeSend,
      });
    } else {
      await beforeSend?.();
      result = await emailProvider.sendEmailWithHtml(prepared.email, {
        onAccepted: accepted,
      });
    }
  } catch (error) {
    if (isKnownNotSent(error))
      await discardUnsentMessageOpen({ token: prepared.token, logger });
    throw error;
  }
  const sentAt = new Date();
  await accepted(result);
  let messageId = result.messageId;
  if (!messageId && resolveMessageId) {
    messageId =
      (await resolveMessageId(result).catch(() => null)) || result.messageId;
  }
  await finishTrackedSend({
    token: prepared.token,
    sentAt,
    messageId,
    threadId: result.threadId,
    html: prepared.email.messageHtml,
    logger,
  });
  return messageId === result.messageId ? result : { ...result, messageId };
}

// Counted from here, not from the row's creation: sending can take many
// seconds, and the receiving server's scanner only sees the mail after that.
async function markSentMessageOpenSent({
  token,
  sentAt,
  logger,
}: {
  token: string | null;
  sentAt: Date;
  logger: Logger;
}) {
  if (!token) return;
  try {
    await prisma.sentMessageOpen.update({ where: { token }, data: { sentAt } });
  } catch (error) {
    logger.warn("Failed to record when the tracked message was sent", {
      error,
    });
  }
}

async function recordPersonLoad(token: string, now: Date) {
  const firstOpen = await prisma.sentMessageOpen.updateMany({
    where: { token, firstOpenedAt: null },
    data: { firstOpenedAt: now, lastOpenedAt: now, openCount: 1 },
  });
  if (firstOpen.count > 0) return;
  await prisma.sentMessageOpen.updateMany({
    where: {
      token,
      lastOpenedAt: { lt: new Date(now.getTime() - 5000) },
    },
    data: { lastOpenedAt: now, openCount: { increment: 1 } },
  });
}

function decodeAuthenticToken(token: string) {
  if (!isSentMessageOpenToken(token)) return null;
  const bytes = Buffer.from(token, "base64url");
  if (
    bytes.length !==
    SENT_MESSAGE_OPEN_TOKEN_PAYLOAD_BYTES + SENT_MESSAGE_OPEN_TOKEN_MAC_BYTES
  ) {
    return null;
  }
  const payload = bytes.subarray(0, SENT_MESSAGE_OPEN_TOKEN_PAYLOAD_BYTES);
  const mac = bytes.subarray(SENT_MESSAGE_OPEN_TOKEN_PAYLOAD_BYTES);
  return secureCompareBuffers(mac, sentMessageOpenTokenMac(payload))
    ? payload
    : null;
}

function sentMessageOpenTokenMac(payload: Buffer) {
  return createHmac("sha256", env.EMAIL_ENCRYPT_SALT)
    .update(payload)
    .digest()
    .subarray(0, SENT_MESSAGE_OPEN_TOKEN_MAC_BYTES);
}

function sentMessageOpenTokenMailboxTag(
  random: Buffer,
  emailAccountId: string,
) {
  return createHmac("sha256", env.EMAIL_ENCRYPT_SALT)
    .update(SENT_MESSAGE_OPEN_MAILBOX_LABEL)
    .update("\0")
    .update(random)
    .update(emailAccountId)
    .digest()
    .subarray(0, SENT_MESSAGE_OPEN_TOKEN_MAILBOX_BYTES);
}
