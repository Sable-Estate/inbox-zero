import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { feedHealth } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { registeredFeedSources } from "@/utils/engine/feed";
import { runFullList } from "@/utils/engine/full-list";
import {
  ensureEngineConnection,
  isMailLink,
  liveSourcesSql,
  PERSON_ORG_SQL,
  retireConnection,
  retirePerson,
} from "@/utils/engine/identity";
import { claimLane, releaseLane, runLane } from "@/utils/engine/outbox";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
import type { EngineSource } from "@/utils/engine/types";
import { finishRemovalsOfLeaver } from "@/utils/projects/worker";
import { cancelHeldLetters } from "@/utils/workflows/runner/held-letters";

const logger = createScopedLogger("engine-sync");

const HEALTH_INTERVAL_MS = 60 * 60 * 1000;
const WORK_LIMIT = 100;
const FULL_LISTS_PER_RUN = 5;
const PARKED_KEPT_DAYS = 30;
const LEAVING_BUDGET_MS = 60 * 1000;

type Work = { action: string; id: string };

// One pass of the link: compare our identities with what still exists, send
// what is due, then start the full lists that are due. A pass with nothing to
// do makes one database query.
// A run stops by itself after its time budget and leaves the rest for the next.
export async function runEngineSync(
  start = new Date(),
  clock: RunClock = createRunClock(start),
) {
  if (!getEngineConfig()) return { engine: "off" as const };

  const now = clock.now();
  let work = await findWork(now);
  const summary = {
    engine: "on" as const,
    retired: 0,
    failed: 0,
    lanes: 0,
    fullLists: 0,
    sent: 0,
    parked: Number(work.find((w) => w.action === "parked")?.id ?? 0),
  };
  work = work.filter((w) => w.action !== "parked");
  if (work.length === 0) return summary;
  const ids = (action: string) =>
    work.filter((w) => w.action === action).map((w) => w.id);

  // Removals first, then the changes that start something new. Finishing what
  // leaving people asked to delete shares one budget, so a stuck engine does
  // not use up the whole run.
  const leaving = createRunClock(clock.now(), undefined, LEAVING_BUDGET_MS);
  const leavingClock = {
    now: () => clock.now(),
    expired: () => clock.expired() || leaving.expired(),
  };
  // One bad id never stops the others: it is counted and found again by the
  // next pass.
  const attempt = async (
    action: string,
    id: string,
    step: () => Promise<void>,
  ) => {
    try {
      await step();
    } catch (error) {
      summary.failed++;
      logger.warn("Engine link step failed", {
        action,
        id,
        error: error instanceof Error ? error.name : "error",
      });
    }
  };
  for (const id of ids("retire_person")) {
    if (clock.expired()) break;
    await attempt("retire_person", id, async () => {
      // What the person asked to delete is finished while the engine knows them.
      if ((await finishRemovalsOfLeaver(id, leavingClock)) === "later") return;
      summary.failed += await retirePerson(id, now);
      summary.retired++;
    });
  }
  // Leaving or changing the company keeps what the person shared.
  for (const id of ids("leave_person")) {
    if (clock.expired()) break;
    await attempt("leave_person", id, async () => {
      if ((await finishRemovalsOfLeaver(id, leavingClock)) === "later") return;
      summary.failed += await retirePerson(id, now, "person_left");
      summary.retired++;
    });
  }
  for (const id of ids("retire_connection")) {
    if (clock.expired()) break;
    await attempt("retire_connection", id, async () => {
      summary.failed += await retireConnection(id, now);
      summary.retired++;
    });
  }
  const signedOut = await prisma.engineConnection.findMany({
    where: { id: { in: ids("signed_out") }, retiredAt: null },
    select: { id: true, personId: true, source: true, sourceRowId: true },
  });
  // A connection whose letters were not all taken back is not marked, so the
  // next pass finds it again.
  const notTakenBack = new Set<string>();
  for (const connection of signedOut) {
    if (!isMailLink(connection.source)) continue;
    const failedBefore = summary.failed;
    await attempt("signed_out", connection.id, async () => {
      summary.failed += await cancelHeldLetters({
        personId: connection.personId,
        mailboxIds: [connection.sourceRowId],
      });
    });
    if (summary.failed > failedBefore) notTakenBack.add(connection.id);
  }
  await Promise.all([
    prisma.engineConnection.updateMany({
      where: {
        id: { in: ids("signed_out").filter((id) => !notTakenBack.has(id)) },
      },
      data: { signedOut: true },
    }),
    // A repaired sign-in of the same account keeps identity and epoch; the
    // full list catches what changed meanwhile.
    prisma.engineConnection.updateMany({
      where: { id: { in: ids("repaired") } },
      data: { signedOut: false, nextFullListAt: now },
    }),
  ]);
  for (const id of ids("relink")) {
    if (clock.expired()) break;
    await attempt("relink", id, async () => {
      const [source, sourceRowId] = splitRef(id);
      await ensureEngineConnection({ source, sourceRowId, now });
    });
  }
  if (ids("purge").length > 0) {
    const { count } = await prisma.engineOutbox.deleteMany({
      where: { parkedCode: { not: null }, createdAt: { lt: keptSince(now) } },
    });
    summary.parked -= count;
  }

  // The sweep may have queued removals and started new links: look again.
  const changed = work.some(
    (w) => !["lane", "full_list", "health", "purge"].includes(w.action),
  );
  if (changed) work = await findWork(clock.now());

  let listsRun = 0;
  for (const id of ids("full_list")) {
    if (clock.expired() || listsRun >= FULL_LISTS_PER_RUN) break;
    await attempt("full_list", id, async () => {
      // What waits and is not held back goes before the list.
      summary.sent += (await runLane(id, clock)).sent;
      const lease = await claimLane(id, clock.now());
      if (!lease) return;
      try {
        const result = await runFullList(id, lease, clock);
        if (result.started) listsRun++;
        if (result.done) summary.fullLists++;
      } finally {
        await releaseLane(lease);
      }
    });
  }

  const lanes = listsRun > 0 ? await findLanes(clock.now()) : ids("lane");
  for (const id of lanes) {
    if (clock.expired()) break;
    await attempt("lane", id, async () => {
      const result = await runLane(id, clock);
      summary.lanes++;
      summary.sent += result.sent;
    });
  }

  // Last, so that a slow engine cannot use up the time of the lanes.
  for (const id of ids("health")) {
    if (clock.expired()) break;
    await attempt("health", id, () => checkHealth(id, clock.now()));
  }
  return summary;
}

function keptSince(now: Date) {
  return new Date(now.getTime() - PARKED_KEPT_DAYS * 24 * 60 * 60 * 1000);
}

async function findLanes(now: Date) {
  const rows = await findWork(now);
  return rows.filter((w) => w.action === "lane").map((w) => w.id);
}

// Everything that needs doing, in one query.
async function findWork(now: Date): Promise<Work[]> {
  const at = Prisma.sql`${now.toISOString()}::timestamp`;
  const keptAt = Prisma.sql`${keptSince(now).toISOString()}::timestamp`;
  const feedSources = registeredFeedSources();
  const feeds = Prisma.sql`ARRAY[${Prisma.join(
    feedSources.length ? feedSources : [""],
  )}]::text[]`;
  // A fixed order would pick the same failing ids every pass; this one changes
  // with the time of the pass.
  const shuffled = (id: Prisma.Sql) =>
    Prisma.sql`md5(${id} || ${now.toISOString()}::text)`;
  const sameLink = Prisma.sql`l.source = c.source AND l.row_id = c."sourceRowId" AND l.account_hash = c."accountHash" AND l.user_id = p."userId"`;

  return await prisma.$queryRaw<Work[]>`
    WITH live AS (${liveSourcesSql()}),
    person_org AS (${PERSON_ORG_SQL})
    (SELECT CASE WHEN u.id IS NULL THEN 'retire_person' ELSE 'leave_person' END AS action, p.id AS id
      FROM "EnginePerson" p
      LEFT JOIN "User" u ON u.id = p."userId"
      LEFT JOIN person_org po ON po.user_id = p."userId"
      WHERE p."retiredAt" IS NULL AND (
        u.id IS NULL
        OR (po.org_id IS NULL AND p."orgId" NOT LIKE 'private-%')
        OR (po.org_id IS NOT NULL AND po.org_id <> p."orgId"))
      ORDER BY ${shuffled(Prisma.sql`p.id`)}
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT 'retire_person', p.id
      FROM "EnginePerson" p
      WHERE p."retiredAt" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = p."userId")
        AND NOT EXISTS (SELECT 1 FROM "EngineOutbox" o WHERE o."personId" = p.id)
      ORDER BY ${shuffled(Prisma.sql`p.id`)}
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT 'retire_connection', c.id
      FROM "EngineConnection" c JOIN "EnginePerson" p ON p.id = c."personId"
      WHERE c."retiredAt" IS NULL AND p."retiredAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM live l WHERE ${sameLink})
      ORDER BY ${shuffled(Prisma.sql`c.id`)}
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT CASE WHEN l.signed_out THEN 'signed_out' ELSE 'repaired' END, c.id
      FROM "EngineConnection" c JOIN "EnginePerson" p ON p.id = c."personId"
      JOIN live l ON ${sameLink}
      WHERE c."retiredAt" IS NULL AND p."retiredAt" IS NULL
        AND l.signed_out <> c."signedOut"
      ORDER BY ${shuffled(Prisma.sql`c.id`)}
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT 'relink', l.source || ':' || l.row_id
      FROM live l
      WHERE l.source = ANY(${feeds})
        AND NOT EXISTS (SELECT 1 FROM "EngineConnection" c
          WHERE c.source = l.source AND c."sourceRowId" = l.row_id AND c."retiredAt" IS NULL)
      ORDER BY ${shuffled(Prisma.sql`l.source || ':' || l.row_id`)}
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT 'lane', h.lane FROM (
        SELECT DISTINCT ON (lane) COALESCE(o."connectionId", o."personId") AS lane, o."nextTryAt", o.kind
        FROM "EngineOutbox" o WHERE o."parkedCode" IS NULL
        ORDER BY lane, o.seq) h
      LEFT JOIN "EngineConnection" c ON c.id = h.lane
      WHERE h."nextTryAt" <= ${at}
        AND NOT (h.kind = 'batch' AND COALESCE(c."holdUntil" > ${at}, false))
      ORDER BY h."nextTryAt", h.lane
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT 'full_list', c.id
      FROM "EngineConnection" c
      WHERE c."retiredAt" IS NULL AND NOT c."signedOut"
        AND c."nextFullListAt" <= ${at} AND c.source = ANY(${feeds})
        AND (c."listId" IS NOT NULL OR NOT EXISTS (SELECT 1 FROM "EngineOutbox" o
          WHERE o."connectionId" = c.id AND o."parkedCode" IS NULL
            AND o."nextTryAt" > ${at}))
      ORDER BY c."nextFullListAt"
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT 'health', p.id
      FROM "EnginePerson" p
      WHERE p."retiredAt" IS NULL AND p."nextHealthAt" <= ${at}
        AND EXISTS (SELECT 1 FROM "EngineConnection" c
          WHERE c."personId" = p.id AND c."retiredAt" IS NULL AND c.source = ANY(${feeds}))
      ORDER BY p."nextHealthAt"
      LIMIT ${WORK_LIMIT})
    UNION ALL
    (SELECT 'purge', '' WHERE EXISTS (SELECT 1 FROM "EngineOutbox" o
      WHERE o."parkedCode" IS NOT NULL AND o."createdAt" < ${keptAt}))
    UNION ALL
    (SELECT 'parked', COUNT(*)::text FROM "EngineOutbox" o WHERE o."parkedCode" IS NOT NULL)`;
}

// The engine counts what it is missing; a connection with a gap gets its full
// list brought forward.
async function checkHealth(personId: string, now: Date) {
  const person = await prisma.enginePerson.findFirst({
    where: { id: personId, retiredAt: null },
  });
  if (!person) return;
  await prisma.enginePerson.updateMany({
    where: { id: personId },
    data: { nextHealthAt: new Date(now.getTime() + HEALTH_INTERVAL_MS) },
  });
  try {
    const health = await feedHealth({ personId, orgId: person.orgId });
    const gaps = health.connections
      .filter((c) => c.missing > 0)
      .map((c) => c.connection_id);
    if (gaps.length === 0) return;
    await prisma.engineConnection.updateMany({
      where: {
        id: { in: gaps },
        personId,
        retiredAt: null,
        // not again right after a list that just ran
        OR: [
          { lastFullListAt: null },
          {
            lastFullListAt: {
              lt: new Date(now.getTime() - HEALTH_INTERVAL_MS),
            },
          },
        ],
      },
      data: { nextFullListAt: now },
    });
  } catch (error) {
    logger.warn("Feed health check failed", {
      error: error instanceof Error ? error.name : "error",
    });
  }
}

function splitRef(ref: string): [EngineSource, string] {
  const at = ref.indexOf(":");
  return [ref.slice(0, at) as EngineSource, ref.slice(at + 1)];
}
