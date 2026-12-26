import prisma from "@/utils/prisma";
import { cancelHeldEmail } from "@/utils/scheduled-email/service";
import { runStateSchema } from "@/utils/workflows/runner/state";

// Open runs of a person: a person has a handful at most.
const MAX_OPEN_RUNS = 1000;

// Takes back the letters of a person's open runs that still wait in their time
// to undo, for a link to the engine that ends. A letter that is saved but not
// yet held is taken too: the cancelled mark keeps the runner from holding it
// afterwards. With mailboxIds, only the letters of those mailboxes.
export async function cancelHeldLetters({
  personId,
  mailboxIds,
}: {
  personId: string;
  mailboxIds?: string[];
}): Promise<void> {
  const runs = await prisma.workflowRun.findMany({
    where: { personId, finishedAt: null },
    select: { state: true },
    take: MAX_OPEN_RUNS,
  });
  let failed: unknown = null;
  for (const run of runs) {
    const state = runStateSchema.safeParse(run.state);
    if (!state.success || state.data.phase !== "sending") continue;
    const { send } = state.data;
    const { emailAccountId } = send.letter;
    if (mailboxIds && !mailboxIds.includes(emailAccountId)) continue;
    try {
      await cancelHeldEmail(emailAccountId, send.id);
    } catch (error) {
      failed = error;
    }
  }
  if (failed) throw failed;
}
