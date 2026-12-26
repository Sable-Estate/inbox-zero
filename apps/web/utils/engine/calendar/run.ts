import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { getEngineConfig } from "@/utils/engine/config";
import { runCalendarReader } from "@/utils/engine/calendar/reader";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";

const logger = createScopedLogger("engine-calendar");

const RUN_BUDGET_MS = 200 * 1000;
const ACCOUNTS_AT_ONCE = 5;
const FIND_LIMIT = 200;

// One cron run: up to five accounts at once, one run per account, an error in
// one never stops another. With the engine off nothing is queried or asked.
export async function runEngineCalendar(
  start = new Date(),
  clock: RunClock = createRunClock(start, undefined, RUN_BUDGET_MS),
) {
  if (!getEngineConfig()) return { engine: "off" as const };

  const ids = await findDue(clock.now());
  let accounts = 0;
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: ACCOUNTS_AT_ONCE }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        if (clock.expired()) return;
        try {
          if ((await runCalendarReader(id, clock)).ran) accounts++;
        } catch (error) {
          logger.error("Calendar reader crashed", {
            connectionId: id,
            error: error instanceof Error ? error.name : "error",
          });
        }
      }
    }),
  );
  return { engine: "on" as const, accounts };
}

async function findDue(now: Date) {
  const rows = await prisma.engineConnection.findMany({
    where: {
      source: "calendar",
      retiredAt: null,
      OR: [
        {
          signedOut: false,
          OR: [
            { mailReader: null },
            {
              mailReader: {
                nextReadAt: { lte: now },
                OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
              },
            },
          ],
        },
        // A signed-out account still holding events: take them out of the index.
        { signedOut: true, mailItems: { some: {} } },
      ],
    },
    select: { id: true, mailReader: { select: { nextReadAt: true } } },
    take: FIND_LIMIT,
  });
  return rows
    .sort(
      (a, b) =>
        (a.mailReader?.nextReadAt.getTime() ?? 0) -
        (b.mailReader?.nextReadAt.getTime() ?? 0),
    )
    .map((r) => r.id);
}
