import prisma from "@/utils/prisma";
import type { EmailProvider } from "@/utils/email/types";
import { mapWithConcurrency } from "@/utils/async";
import { saveMailWork } from "@/utils/mail-work/store";
import { readMessageMarks } from "@/utils/redis/message-processing";
import {
  chunk,
  ensureTime,
  listMessageIds,
  type RunContext,
} from "@/utils/mail-daily-check/context";
import type { Counts } from "@/utils/mail-daily-check/counts";

const MARK_READS_AT_ONCE = 20;
export const LOOKUP_CHUNK = 1000;

type ArrivedCounts = Pick<
  Counts,
  "arrived" | "handled" | "waiting" | "movedIn" | "missed"
>;

/**
 * Counts the mail of the window against what the webhook and the mail work
 * left behind, and saves the missed mail that has no row. A part that fails
 * counts and saves nothing.
 */
export async function countArrivedMail({
  ctx,
  provider,
  emailAccountId,
  userEmail,
  matchingOnly,
  from,
  to,
  now,
}: {
  ctx: RunContext;
  provider: EmailProvider;
  emailAccountId: string;
  userEmail: string;
  matchingOnly: boolean;
  from: Date;
  to: Date;
  now: Date;
}): Promise<ArrivedCounts> {
  const counts: ArrivedCounts = {
    arrived: 0,
    handled: 0,
    waiting: 0,
    movedIn: 0,
    missed: 0,
  };
  if (from >= to) return counts;

  // The webhook leaves no mark for the inbox mail of a mailbox without rules.
  const folders = matchingOnly
    ? (["sent"] as const)
    : (["inbox", "sent"] as const);
  // The whole window first and the last 30 minutes second: mail that arrives
  // in between is in the second list and so not counted.
  const whole = new Map<string, string | undefined>();
  for (const folder of folders) {
    for (const [id, threadId] of await listMessageIds({
      ctx,
      emailAccountId,
      provider,
      folder,
      after: from,
    })) {
      whole.set(id, threadId);
    }
  }
  const recent = new Set<string>();
  for (const folder of folders) {
    for (const id of (
      await listMessageIds({
        ctx,
        emailAccountId,
        provider,
        folder,
        after: to,
      })
    ).keys()) {
      recent.add(id);
    }
  }
  const ids = [...whole.keys()].filter((id) => !recent.has(id));
  counts.arrived = ids.length;

  ensureTime(ctx);
  const [executed, rows] = await Promise.all([
    findExecuted(emailAccountId, ids),
    findRows(emailAccountId, ids),
  ]);
  const toRead = ids.filter((id) => !executed.has(id));
  const marks = new Map<string, { done: boolean; movedIn: boolean }>();
  for (const batch of chunk(toRead, MARK_READS_AT_ONCE)) {
    ensureTime(ctx);
    const read = await mapWithConcurrency(batch, MARK_READS_AT_ONCE, (id) =>
      readMessageMarks({ userEmail, messageId: id }),
    );
    batch.forEach((id, i) => marks.set(id, read[i]));
  }

  const toSave: {
    emailAccountId: string;
    messageId: string;
    threadId?: string;
  }[] = [];
  for (const id of ids) {
    const row = rows.get(id);
    if (executed.has(id) || marks.get(id)?.done) counts.handled++;
    else if (row && !row.givenUp) counts.waiting++;
    else if (row?.givenUp) counts.missed++;
    else if (marks.get(id)?.movedIn) counts.movedIn++;
    else {
      counts.missed++;
      toSave.push({ emailAccountId, messageId: id, threadId: whole.get(id) });
    }
  }

  ensureTime(ctx);
  // A save still running at the deadline may finish after the mailbox is
  // reported out of time: its rows stay, only today's `missed` is low, and the
  // next run finds them as `waiting`.
  await saveMailWork(toSave, 0, now);
  return counts;
}

async function findExecuted(emailAccountId: string, ids: string[]) {
  const found = new Set<string>();
  for (const part of chunk(ids, LOOKUP_CHUNK)) {
    const executed = await prisma.executedRule.findMany({
      where: { emailAccountId, messageId: { in: part } },
      select: { messageId: true },
    });
    for (const { messageId } of executed) found.add(messageId);
  }
  return found;
}

async function findRows(emailAccountId: string, ids: string[]) {
  const found = new Map<string, { givenUp: boolean }>();
  for (const part of chunk(ids, LOOKUP_CHUNK)) {
    const rows = await prisma.mailWork.findMany({
      where: { emailAccountId, messageId: { in: part } },
      select: { messageId: true, givenUpAt: true },
    });
    for (const { messageId, givenUpAt } of rows) {
      found.set(messageId, { givenUp: !!givenUpAt });
    }
  }
  return found;
}
