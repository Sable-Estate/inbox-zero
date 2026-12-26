import { env } from "@/env";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { getEngineConfig } from "@/utils/engine/config";
import { openBookSource } from "@/utils/engine/address-books/open-source";
import {
  type OpenBookSource,
  runBookSync,
} from "@/utils/engine/address-books/sync";
import type { RunClock } from "@/utils/engine/run-clock";

const logger = createScopedLogger("engine-address-books");

const MAILBOXES_AT_ONCE = 3;
const FIND_LIMIT = 100;

// The end of a cron run: the mailboxes that are due, a few at once, an error
// in one never stops another. With the engine off nothing is queried.
export async function runAddressBooks(
  clock: RunClock,
  openSource: OpenBookSource = openBookSource,
) {
  if (!getEngineConfig()) return { engine: "off" as const };
  // The setting that asks for the address book on the consent screen also
  // decides whether it is read.
  if (!env.NEXT_PUBLIC_CONTACTS_ENABLED)
    return { engine: "on" as const, mailboxes: 0 };
  const queue = await findDue(clock.now());
  let mailboxes = 0;
  await Promise.all(
    Array.from({ length: MAILBOXES_AT_ONCE }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        if (clock.expired()) return;
        try {
          const result = await runBookSync({
            connectionId: id,
            clock,
            openSource,
          });
          if (result.ran) mailboxes++;
        } catch (error) {
          logger.error("Address book sync crashed", {
            connectionId: id,
            error: error instanceof Error ? error.name : "error",
          });
        }
      }
    }),
  );
  return { engine: "on" as const, mailboxes };
}

export async function findDue(now: Date) {
  const at = now.toISOString();
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM "EngineConnection" c
    LEFT JOIN "EngineBookSync" s ON s."connectionId" = c.id
    WHERE c.source IN ('gmail', 'microsoft_mail')
      AND c."retiredAt" IS NULL AND NOT c."signedOut"
      AND (s."connectionId" IS NULL
        OR (s."nextAt" <= ${at}::timestamp
          AND (s."holdUntil" IS NULL OR s."holdUntil" <= ${at}::timestamp)))
    ORDER BY s."nextAt" ASC NULLS FIRST, c.id
    LIMIT ${FIND_LIMIT}`;
  return rows.map((r) => r.id);
}
