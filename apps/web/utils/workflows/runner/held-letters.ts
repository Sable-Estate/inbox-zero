import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { cancelHeldEmail } from "@/utils/scheduled-email/service";
import { runStateSchema } from "@/utils/workflows/runner/state";

const logger = createScopedLogger("workflow-held-letters");

// Open runs of a person: a person has a handful at most.
const MAX_OPEN_RUNS = 1000;

// Takes back the letters of a person's open runs that still wait in their time
// to undo, for a link to the engine that ends. A letter that is saved but not
// yet held is taken too: the cancelled mark keeps the runner from holding it
// afterwards. With mailboxIds, only the letters of those mailboxes.
// Never throws: ending the link goes on, and the runner takes back a letter
// that was missed. Returns how many letters could not be taken back: each
// error counts, open runs that cannot be read count as one, and so does each
// run whose state cannot be read. A letter that has
// left or whose mailbox is gone does not count.
export async function cancelHeldLetters({
  personId,
  mailboxIds,
}: {
  personId: string;
  mailboxIds?: string[];
}): Promise<number> {
  let runs: { id: string; state: unknown }[];
  try {
    runs = await prisma.workflowRun.findMany({
      where: {
        personId,
        finishedAt: null,
        AND: [
          { state: { path: ["phase"], equals: "sending" } },
          ...(mailboxIds
            ? [
                {
                  OR: mailboxIds.map((id) => ({
                    state: {
                      path: ["send", "letter", "emailAccountId"],
                      equals: id,
                    },
                  })),
                },
              ]
            : []),
        ],
      },
      select: { id: true, state: true },
      orderBy: { createdAt: "desc" },
      take: MAX_OPEN_RUNS,
    });
  } catch (error) {
    logger.warn("Could not read the open runs to take back letters", {
      personId,
      error: errorName(error),
    });
    return 1;
  }
  if (runs.length === MAX_OPEN_RUNS) {
    logger.warn("Open runs reached the cap, older letters are left", {
      personId,
      cap: MAX_OPEN_RUNS,
    });
  }
  let failed = 0;
  for (const run of runs) {
    const state = runStateSchema.safeParse(run.state);
    if (!state.success) {
      failed++;
      logger.warn("Could not read a run to take back its letter", {
        personId,
        runId: run.id,
      });
      continue;
    }
    if (state.data.phase !== "sending") continue;
    const { send } = state.data;
    const { emailAccountId } = send.letter;
    try {
      const mailbox = await prisma.emailAccount.findUnique({
        where: { id: emailAccountId },
        select: { id: true },
      });
      if (!mailbox) continue;
      await cancelHeldEmail(emailAccountId, send.id);
    } catch (error) {
      failed++;
      logger.warn("Could not take back a letter", {
        personId,
        runId: run.id,
        error: errorName(error),
      });
    }
  }
  return failed;
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : "error";
}
