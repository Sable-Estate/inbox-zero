import { Prisma } from "@/generated/prisma/client";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { getEngineConfig } from "@/utils/engine/config";
import type { RunClock } from "@/utils/engine/run-clock";
import type { StoredRefKind } from "./contract";
import { askRefForThing, REF_WAIT_MS } from "./store";

const logger = createScopedLogger("refs-sync");

export const REFS_PER_RUN = 100;

type Candidate = {
  kind: StoredRefKind;
  target_id: string;
  user_id: string;
};

// One pass: ask for the ids of outputs and rules that have none, newest
// never-tried things first, then the ones waiting longest. Each call uses
// REF_WAIT_MS, and the run clock is checked before every call, so what is
// left waits for a later run.
export async function runRefSync(clock: RunClock) {
  const summary = { asked: 0, stored: 0, failed: 0 };
  if (!getEngineConfig()) return summary;

  const candidates = await findCandidates(clock.now());
  for (const candidate of candidates) {
    if (clock.expired()) break;
    try {
      summary.asked++;
      const ref = await askRefForThing({
        userId: candidate.user_id,
        kind: candidate.kind,
        targetId: candidate.target_id,
        timeoutMs: REF_WAIT_MS,
      });
      if (ref) summary.stored++;
    } catch (error) {
      summary.failed++;
      logger.warn("Ref sync step failed", {
        kind: candidate.kind,
        targetId: candidate.target_id,
        error: error instanceof Error ? error.name : "error",
      });
    }
  }
  return summary;
}

// Only things of people with an active EnginePerson; the others wait until
// the engine knows them. A thing counts as without an id when it has no
// non-alias row with one, so a dropped merge row is asked again.
async function findCandidates(now: Date): Promise<Candidate[]> {
  const at = Prisma.sql`${now.toISOString()}::timestamp`;
  return await prisma.$queryRaw<Candidate[]>`
    WITH candidates AS (
      SELECT 'output'::text AS kind, o.id AS target_id, o."userId" AS user_id,
        o."madeAt" AS made_at, r."lastTryAt" AS last_try_at, (r.id IS NULL) AS never_tried
      FROM "SavedOutput" o
      LEFT JOIN "Ref" r
        ON r."userId" = o."userId" AND r.kind = 'output' AND r."targetId" = o.id AND r.alias = false
      WHERE o."deletedAt" IS NULL
        AND (r.id IS NULL OR (r."shortId" IS NULL AND r."nextTryAt" <= ${at}))
      UNION ALL
      SELECT 'rule', ru.id, ea."userId", ru."createdAt", r."lastTryAt", (r.id IS NULL)
      FROM "Rule" ru
      JOIN "EmailAccount" ea ON ea.id = ru."emailAccountId"
      LEFT JOIN "Ref" r
        ON r."userId" = ea."userId" AND r.kind = 'rule' AND r."targetId" = ru.id AND r.alias = false
      WHERE r.id IS NULL OR (r."shortId" IS NULL AND r."nextTryAt" <= ${at})
    )
    SELECT c.kind, c.target_id, c.user_id
    FROM candidates c
    JOIN "EnginePerson" p ON p."userId" = c.user_id AND p."retiredAt" IS NULL
    ORDER BY c.never_tried DESC,
      CASE WHEN c.never_tried THEN c.made_at END DESC NULLS LAST,
      c.last_try_at ASC NULLS LAST
    LIMIT ${REFS_PER_RUN}`;
}
