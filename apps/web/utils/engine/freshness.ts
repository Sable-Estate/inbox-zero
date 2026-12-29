import prisma from "@/utils/prisma";
import { failureWaitMs } from "@/utils/engine/mail/lease";

const BEHIND_MS = 15 * 60 * 1000;

export type IndexFreshness = {
  behind: boolean;
  through: string | null;
  catchingUp: boolean;
};

// How far behind the person's mail indexing is, from the reader's own state
// (not the engine's indexed_through, which would call a quiet mailbox late).
// The oldest connection counts. A failing reader's nextReadAt lies ahead by
// failureWaitMs(tries), so subtract that to find when it fell behind; otherwise
// the oldest unparked batch marks the wait.
export async function indexFreshness(
  userId: string,
  now = new Date(),
): Promise<IndexFreshness> {
  const connections = await prisma.engineConnection.findMany({
    where: {
      source: { in: ["gmail", "microsoft_mail", "imap_mail"] },
      retiredAt: null,
      signedOut: false,
      person: { userId, retiredAt: null },
    },
    select: { id: true },
  });

  let oldest: number | null = null;
  let catchingUp = false;
  for (const { id } of connections) {
    const reader = await prisma.engineMailReader.findUnique({
      where: { connectionId: id },
    });
    if (!reader) continue;
    if (!reader.catchupDone) catchingUp = true;
    const readerSince =
      reader.tries > 0
        ? reader.nextReadAt.getTime() - failureWaitsMs(reader.tries)
        : reader.nextReadAt.getTime();
    const batch = await prisma.engineOutbox.findFirst({
      where: { connectionId: id, kind: "batch", parkedCode: null },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    const behindSince = batch
      ? Math.min(readerSince, batch.createdAt.getTime())
      : readerSince;
    oldest = oldest === null ? behindSince : Math.min(oldest, behindSince);
  }

  if (oldest === null) return { behind: false, through: null, catchingUp };
  const behind = now.getTime() - oldest > BEHIND_MS;
  return {
    behind,
    through: behind ? new Date(oldest).toISOString() : null,
    catchingUp,
  };
}

// nextReadAt lies one wait after the last failed try, so the failures began
// about the waits of all earlier tries before that.
function failureWaitsMs(tries: number) {
  let total = 0;
  for (let i = 1; i <= tries; i++) total += failureWaitMs(i);
  return total;
}
