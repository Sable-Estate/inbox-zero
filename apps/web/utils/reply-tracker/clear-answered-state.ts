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

// "failed": the label is still on and the tracker still open, so the mail must
// be tried again. "nothing": there was nothing to clear.
export type ClearAnsweredStateResult = "cleared" | "nothing" | "failed";

export class AnsweredStateNotClearedError extends Error {
  constructor() {
    super("Could not remove the answered conversation status label");
    this.name = "AnsweredStateNotClearedError";
  }
}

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
}): Promise<ClearAnsweredStateResult> {
  if (getAutomaticKind(message)) return "nothing";

  const messageDate = internalDateToDate(message.internalDate);

  const trackers = await prisma.threadTracker.findMany({
    where: {
      emailAccountId,
      threadId: message.threadId,
      type: trackerType,
      sentAt: { lt: messageDate },
      // A reminded tracker is resolved by the follow-up code, which leaves the
      // label on. Once this mail cleared it, it was changed after the mail
      // arrived, so the same mail again finds nothing to do.
      OR: [
        { resolved: false },
        {
          resolved: true,
          followUpAppliedAt: { not: null },
          updatedAt: { lt: messageDate },
        },
      ],
    },
    select: { id: true },
  });
  if (!trackers.length) return "nothing";

  // A provider error while the labels are looked up leaves the label on just
  // as a failed removal does, so the mail is tried again.
  const removed = await removeConflictingThreadStatusLabels({
    emailAccountId,
    threadId: message.threadId,
    systemType: null,
    only: STATUS_FOR_TRACKER[trackerType],
    provider,
    logger,
  }).catch((error) => {
    logger.error("Error looking up the status label to remove", { error });
    return false;
  });
  if (!removed) return "failed";

  await withPrismaRetry(
    () =>
      prisma.threadTracker.updateMany({
        where: { id: { in: trackers.map((tracker) => tracker.id) } },
        data: { resolved: true },
      }),
    { logger },
  );
  return "cleared";
}
