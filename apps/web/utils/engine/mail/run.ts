import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { getEngineConfig } from "@/utils/engine/config";
import { runMailReader } from "@/utils/engine/mail/reader";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";

const logger = createScopedLogger("engine-mail");

const RUN_BUDGET_MS = 200 * 1000;
const MAILBOXES_AT_ONCE = 5;
const FIND_LIMIT = 200;

// One cron run: up to five mailboxes at once, one run per mailbox, an error in
// one never stops another. With the engine off nothing is queried or asked.
export async function runEngineMail(
  start = new Date(),
  clock: RunClock = createRunClock(start, undefined, RUN_BUDGET_MS),
) {
  if (!getEngineConfig()) return { engine: "off" as const };

  const ids = await findDue(clock.now());
  let mailboxes = 0;
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: MAILBOXES_AT_ONCE }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        if (clock.expired()) return;
        try {
          if ((await runMailReader(id, clock)).ran) mailboxes++;
        } catch (error) {
          logger.error("Mail reader crashed", {
            connectionId: id,
            error: error instanceof Error ? error.name : "error",
          });
        }
      }
    }),
  );
  return { engine: "on" as const, mailboxes };
}

// Mailboxes without a reader first, then the longest waiting, before the limit.
export async function findDue(now: Date) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM "EngineConnection" c
    LEFT JOIN "EngineMailReader" r ON r."connectionId" = c.id
    WHERE c.source IN ('gmail', 'microsoft_mail', 'imap_mail')
      AND c."retiredAt" IS NULL AND NOT c."signedOut"
      AND (r."connectionId" IS NULL
        OR (r."nextReadAt" <= ${now.toISOString()}::timestamp AND (r."leaseUntil" IS NULL OR r."leaseUntil" < ${now.toISOString()}::timestamp)))
    ORDER BY (r."connectionId" IS NOT NULL), r."nextReadAt" ASC, c.id
    LIMIT ${FIND_LIMIT}`;
  return rows.map((r) => r.id);
}
