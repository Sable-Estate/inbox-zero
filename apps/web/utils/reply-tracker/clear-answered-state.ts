import prisma from "@/utils/prisma";
import { withPrismaRetry } from "@/utils/prisma-retry";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import type { ParsedMessage } from "@/utils/types";
import { internalDateToDate } from "@/utils/date";
import { ThreadTrackerType } from "@/generated/prisma/enums";
import { removeConflictingThreadStatusLabels } from "@/utils/reply-tracker/label-helpers";
import { getAutomaticKind } from "@/utils/reply-tracker/automatic-message";

const STATUS_FOR_TRACKER = {
  [ThreadTrackerType.NEEDS_REPLY]: "TO_REPLY",
  [ThreadTrackerType.AWAITING]: "AWAITING_REPLY",
} as const;

// With AI labels off nothing decides an answer from the text, so any later real
// mail in the other direction counts as the answer: the label goes and the
// tracker is resolved. Needs no AI.
export async function clearAnsweredState({
  emailAccountId,
  message,
  trackerType,
  provider,
  logger,
}: {
  emailAccountId: string;
  message: ParsedMessage;
  trackerType: "NEEDS_REPLY" | "AWAITING";
  provider: EmailProvider;
  logger: Logger;
}): Promise<boolean> {
  if (getAutomaticKind(message)) return false;

  const trackers = await prisma.threadTracker.findMany({
    where: {
      emailAccountId,
      threadId: message.threadId,
      type: trackerType,
      sentAt: { lt: internalDateToDate(message.internalDate) },
      // A reminded tracker is resolved by the follow-up code, which leaves the label on.
      OR: [
        { resolved: false },
        { resolved: true, followUpAppliedAt: { not: null } },
      ],
    },
    select: { id: true },
  });
  if (!trackers.length) return false;

  const removed = await removeConflictingThreadStatusLabels({
    emailAccountId,
    threadId: message.threadId,
    systemType: null,
    only: STATUS_FOR_TRACKER[trackerType],
    provider,
    logger,
  });
  if (!removed) return false;

  await withPrismaRetry(
    () =>
      prisma.threadTracker.updateMany({
        where: { id: { in: trackers.map((tracker) => tracker.id) } },
        data: { resolved: true },
      }),
    { logger },
  );
  return true;
}
