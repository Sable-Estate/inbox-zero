import prisma from "@/utils/prisma";
import { MAIL_CHECK_ROW_ID, timestamp } from "@/utils/mail-work/store";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Asks the mail work run to look through the mail received since `from`,
 * because its notices may never have reached us. Of two requests the earlier
 * date counts, but never one before the mailbox was added: rules start with
 * new mail. Throws if the request can't be saved.
 */
export async function requestMailCheck(
  { emailAccountId, from }: { emailAccountId: string; from: Date },
  now = new Date(),
) {
  await prisma.$transaction([
    // The next try always changes, so that a check that is running now doesn't
    // clear this request. A wait that is still going on is kept.
    prisma.$executeRaw`
      UPDATE "EmailAccount" SET
        "mailCheckFrom" =
          LEAST("mailCheckFrom", GREATEST(${timestamp(from)}, "createdAt")),
        "mailCheckNextTryAt" = GREATEST(
          "mailCheckNextTryAt" + interval '1 millisecond', ${timestamp(now)})
      WHERE id = ${emailAccountId}`,
    // Each request gets the full 24 hours.
    prisma.mailWork.updateMany({
      where: { emailAccountId, messageId: MAIL_CHECK_ROW_ID },
      data: { createdAt: now },
    }),
  ]);
}

/**
 * For a mailbox whose notices were interrupted: call it once the new watch is
 * running and before it is saved. `endedAt` is null when the end of the old
 * watch is not known. A mailbox that never had a watch asks for nothing.
 */
export async function requestMailCheckAfterWatchEnded({
  emailAccountId,
  endedAt,
  hadWatch,
}: {
  emailAccountId: string;
  endedAt: Date | null;
  hadWatch: boolean;
}) {
  if (!endedAt && !hadWatch && !(await hasRuleRun(emailAccountId))) return;
  await requestMailCheck({
    emailAccountId,
    from: endedAt ?? getEarliestMailCheckDate(),
  });
}

/**
 * For when it is not known since when notices are missing. Rules never run on
 * mail older than this.
 */
export function getEarliestMailCheckDate(now = new Date()) {
  return new Date(now.getTime() - DAY_MS);
}

// Unwatching clears the watch, but rules only run once a mailbox was watched.
async function hasRuleRun(emailAccountId: string) {
  const ruleRun = await prisma.executedRule.findFirst({
    where: { emailAccountId },
    select: { id: true },
  });
  return ruleRun !== null;
}
