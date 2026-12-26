import "server-only";
import { createHmac } from "node:crypto";
import prisma from "@/utils/prisma";
import { env } from "@/env";
import { toAbsoluteUrl } from "@/utils/branding";
import { secureCompare } from "@/utils/crypto-compare";
import { isDuplicateError } from "@/utils/prisma-helpers";
import { createScopedLogger, type Logger } from "@/utils/logger";
import { classifySentMessageOpenLoad } from "@/utils/email/sent-message-open/sent-message-open";
import { isSentMessageOpenTrackingOn } from "@/utils/email/sent-message-open/sent-message-open-tracking";
import {
  findSentFileLinkTokens,
  isWrappableShareId,
  sentFileLinkPath,
  splitSentFileLinkToken,
} from "./sent-file-link";

const MAC_BYTES = 12;
const recordLogger = createScopedLogger("sent-file-link");

export function createSentFileLinkToken(shareId: string) {
  return `${shareId}.${sentFileLinkMac(shareId)}`;
}

/** The provider's share id, or null when the token was not made by us. */
export function readSentFileLinkToken(token: string) {
  const parts = splitSentFileLinkToken(token);
  if (!parts) return null;
  return secureCompare(parts.mac, sentFileLinkMac(parts.shareId))
    ? parts.shareId
    : null;
}

/**
 * Our short address for a new provider link. Anything that goes wrong, or the
 * switch being off, hands back the provider's own link: the file must always
 * stay reachable.
 */
export async function createSentFileLink({
  userId,
  emailAccountId,
  shareId,
  providerUrl,
  logger,
}: {
  userId: string;
  emailAccountId: string;
  shareId: string;
  providerUrl: string;
  logger: Logger;
}): Promise<string> {
  try {
    if (!isWrappableShareId(shareId)) return providerUrl;
    const account = await prisma.emailAccount.findFirst({
      where: { id: emailAccountId, userId },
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
      return providerUrl;
    }

    const stored = await storeLink({ userId, emailAccountId, shareId });
    if (!stored) return providerUrl;
    return toAbsoluteUrl(sentFileLinkPath(createSentFileLinkToken(shareId)));
  } catch (error) {
    logger.warn("Could not make a file link that shows when it is opened", {
      error,
    });
    return providerUrl;
  }
}

/**
 * Ties the file links found in an email's HTML to that email. The first email
 * keeps a link; the same link in another conversation stops the counting.
 * Reads only the HTML and never throws.
 */
export async function tieSentFileLinks({
  html,
  sentMessageOpenToken,
  logger,
}: {
  html: string;
  sentMessageOpenToken: string;
  logger: Logger;
}) {
  try {
    const tokens = findSentFileLinkTokens({
      html,
      appOrigin: new URL(toAbsoluteUrl("/")).origin,
    });
    if (tokens.length === 0) return;
    const row = await prisma.sentMessageOpen.findUnique({
      where: { token: sentMessageOpenToken },
      select: {
        id: true,
        threadId: true,
        emailAccount: { select: { userId: true } },
      },
    });
    if (!row) return;
    const sentMessageOpen = {
      id: row.id,
      threadId: row.threadId,
      userId: row.emailAccount.userId,
    };
    for (const token of tokens) {
      const shareId = readSentFileLinkToken(token);
      if (!shareId) continue;
      await tieOne({ shareId, sentMessageOpen });
    }
  } catch (error) {
    logger.error("Failed to tie file links to a sent message", { error });
  }
}

/**
 * Counts one opening reported by the file page. Returns true when it counted.
 * Never throws: the file opens whatever happens here.
 */
export async function recordSentFileOpening({
  token,
  userAgent,
  loadedAt,
  signedInUserId,
}: {
  token: string;
  userAgent: string | null;
  loadedAt: Date;
  signedInUserId: string | null;
}) {
  try {
    const shareId = readSentFileLinkToken(token);
    if (!shareId) return false;
    const link = await prisma.sentFileLink.findUnique({
      where: { shareId },
      select: {
        userId: true,
        leftConversationAt: true,
        sentMessageOpen: {
          select: {
            createdAt: true,
            sentAt: true,
            emailAccount: {
              select: {
                sentMessageOpenTrackingChoice: true,
                user: { select: { email: true } },
              },
            },
          },
        },
      },
    });
    const email = link?.sentMessageOpen;
    if (!link || !email || link.leftConversationAt) return false;
    if (signedInUserId && signedInUserId === link.userId) return false;
    if (
      !isSentMessageOpenTrackingOn({
        chosen: email.emailAccount.sentMessageOpenTrackingChoice,
        userEmail: email.emailAccount.user?.email,
      })
    ) {
      return false;
    }
    const kind = classifySentMessageOpenLoad({
      method: "POST",
      userAgent,
      createdAt: email.createdAt,
      sentAt: email.sentAt,
      loadedAt,
    });
    if (kind !== "person") return false;

    const first = await prisma.sentFileLink.updateMany({
      where: { shareId, firstOpenedAt: null },
      data: { firstOpenedAt: loadedAt, lastOpenedAt: loadedAt, openCount: 1 },
    });
    if (first.count > 0) return true;
    await prisma.sentFileLink.updateMany({
      where: {
        shareId,
        lastOpenedAt: { lt: new Date(loadedAt.getTime() - 5000) },
      },
      data: { lastOpenedAt: loadedAt, openCount: { increment: 1 } },
    });
    return true;
  } catch (error) {
    // Only the error: the opening is a stranger's and is never written down.
    recordLogger.warn("Failed to record a file link opening", { error });
    return false;
  }
}

async function storeLink({
  userId,
  emailAccountId,
  shareId,
}: {
  userId: string;
  emailAccountId: string;
  shareId: string;
}) {
  const existing = await prisma.sentFileLink.findUnique({
    where: { shareId },
    select: { userId: true },
  });
  if (existing) return existing.userId === userId;
  try {
    await prisma.sentFileLink.create({
      data: { shareId, userId, emailAccountId },
    });
  } catch (error) {
    if (!isDuplicateError(error, ["shareId"])) throw error;
  }
  return true;
}

async function tieOne({
  shareId,
  sentMessageOpen,
}: {
  shareId: string;
  sentMessageOpen: { id: string; threadId: string | null; userId: string };
}) {
  const link = await prisma.sentFileLink.findUnique({
    where: { shareId },
    select: LINK_SELECT,
  });
  // Another person's link in this person's email is just a link.
  if (!link || link.userId !== sentMessageOpen.userId) return;
  if (link.sentMessageOpenId === sentMessageOpen.id) return;

  let current = link;
  if (!link.sentMessageOpenId) {
    const claimed = await prisma.sentFileLink.updateMany({
      where: { shareId, sentMessageOpenId: null },
      // Openings left over from an email that is gone are not this email's.
      data: {
        sentMessageOpenId: sentMessageOpen.id,
        firstOpenedAt: null,
        lastOpenedAt: null,
        openCount: 0,
        leftConversationAt: null,
      },
    });
    if (claimed.count > 0) return;
    // Another send took it first: judge against that one.
    const reread = await prisma.sentFileLink.findUnique({
      where: { shareId },
      select: LINK_SELECT,
    });
    if (!reread || reread.sentMessageOpenId === sentMessageOpen.id) return;
    current = reread;
  }
  if (current.leftConversationAt) return;
  // Only two known, different conversations mean the link has left: an unknown
  // one would end the counting for a link that never moved.
  const firstThread = current.sentMessageOpen?.threadId;
  if (
    !firstThread ||
    !sentMessageOpen.threadId ||
    firstThread === sentMessageOpen.threadId
  ) {
    return;
  }
  await prisma.sentFileLink.updateMany({
    where: { shareId, leftConversationAt: null },
    data: { leftConversationAt: new Date() },
  });
}

const LINK_SELECT = {
  userId: true,
  sentMessageOpenId: true,
  leftConversationAt: true,
  sentMessageOpen: { select: { threadId: true } },
} as const;

function sentFileLinkMac(shareId: string) {
  return createHmac("sha256", env.EMAIL_ENCRYPT_SALT)
    .update(`sent-file-link:${shareId}`)
    .digest()
    .subarray(0, MAC_BYTES)
    .toString("hex");
}
