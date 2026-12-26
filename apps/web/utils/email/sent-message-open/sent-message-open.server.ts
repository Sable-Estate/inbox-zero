import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import prisma from "@/utils/prisma";
import { sendComposeDraft } from "@/utils/email/compose-draft";
import { env } from "@/env";
import { toAbsoluteUrl } from "@/utils/branding";
import { secureCompareBuffers } from "@/utils/crypto-compare";
import { isDuplicateError } from "@/utils/prisma-helpers";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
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
  const messageHtml = stripSentMessageOpenPixels(email.messageHtml);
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
    return { email: { ...email, messageHtml }, token: null };
  }
  if (
    !account ||
    !isSentMessageOpenTrackingOn({
      chosen: account.sentMessageOpenTrackingChoice,
      userEmail: account.user?.email,
    })
  ) {
    return {
      email: { ...email, messageHtml },
      token: null,
    };
  }

  const token = createSentMessageOpenToken(emailAccountId);
  if (!isSentMessageOpenToken(token)) {
    logger.error("Generated an invalid sent-message open token");
    return { email: { ...email, messageHtml }, token: null };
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
    return { email: { ...email, messageHtml }, token: null };
  }

  return {
    email: {
      ...email,
      messageHtml: appendSentMessageOpenPixel(
        messageHtml,
        toAbsoluteUrl(sentMessageOpenPath(token)),
      ),
    },
    token,
  };
}

export async function associateSentMessageOpen({
  token,
  messageId,
  threadId,
  logger,
}: {
  token: string | null;
  messageId?: string | null;
  threadId?: string | null;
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
  }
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
  } catch {
    // See above.
  }
}

export async function sendHtmlEmailWithOpenTracking({
  emailAccountId,
  threadId,
  email,
  emailProvider,
  logger,
  beforeSend,
}: {
  emailAccountId: string;
  threadId?: string | null;
  email: SendEmailBody;
  emailProvider: EmailProvider;
  logger: Logger;
  /** Runs directly before the provider is asked to send. */
  beforeSend?: () => Promise<void>;
}) {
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
  if (email.providerDraftId) {
    result = await sendComposeDraft({
      draftId: email.providerDraftId,
      provider: emailProvider,
      email: prepared.email,
      beforeSend,
    });
  } else {
    await beforeSend?.();
    result = await emailProvider.sendEmailWithHtml(prepared.email);
  }
  const sentAt = new Date();
  await Promise.all([
    markSentMessageOpenSent({ token: prepared.token, sentAt, logger }),
    associateSentMessageOpen({
      token: prepared.token,
      messageId: result.messageId,
      threadId: result.threadId,
      logger,
    }),
  ]);
  return result;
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
