import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { createRefs, EngineHttpError } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { isUniqueViolation } from "@/utils/engine/identity";
import { refsCreateResponseSchema, type StoredRefKind } from "./contract";

const logger = createScopedLogger("refs");

// A person is waiting on a tool answer, so this stays under the 3000 of
// INDEX_TIMEOUT_MS. The job passes the same limit per call.
export const REF_WAIT_MS = 2000;
// A refused thing is tried again no sooner than this after its last try.
export const REF_RETRY_AFTER_MS = 60 * 60 * 1000;

export async function getStoredRef({
  userId,
  kind,
  targetId,
}: {
  userId: string;
  kind: StoredRefKind;
  targetId: string;
}): Promise<string | null> {
  const row = await prisma.ref.findFirst({
    where: { userId, kind, targetId, alias: false, shortId: { not: null } },
    select: { shortId: true },
  });
  return row?.shortId ?? null;
}

// One query for a whole list.
export async function getStoredRefs({
  userId,
  kind,
  targetIds,
}: {
  userId: string;
  kind: StoredRefKind;
  targetIds: string[];
}): Promise<Map<string, string>> {
  if (targetIds.length === 0) return new Map();
  const rows = await prisma.ref.findMany({
    where: {
      userId,
      kind,
      targetId: { in: targetIds },
      alias: false,
      shortId: { not: null },
    },
    select: { targetId: true, shortId: true },
  });
  return new Map(rows.map((row) => [row.targetId, row.shortId as string]));
}

// Asks the engine for the thing's short id and stores it. A stored id answers
// without a call; with the engine off or no active EnginePerson there is no
// call and no id (never ensurePerson here — it would create a person).
export async function askRefForThing({
  userId,
  kind,
  targetId,
  timeoutMs = REF_WAIT_MS,
}: {
  userId: string;
  kind: StoredRefKind;
  targetId: string;
  timeoutMs?: number;
}): Promise<string | null> {
  if (!getEngineConfig()) return null;
  const stored = await getStoredRef({ userId, kind, targetId });
  if (stored) return stored;
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true, orgId: true },
  });
  if (!person) return null;

  const now = new Date();
  let answer: unknown;
  try {
    answer = await createRefs(
      { personId: person.id, orgId: person.orgId },
      { items: [{ kind, target_id: targetId }] },
      { timeoutMs },
    );
  } catch (error) {
    const status = error instanceof EngineHttpError ? error.status : 0;
    // A 4xx refuses the request itself; errors and timeouts retry as before.
    const refused = status >= 400 && status < 500;
    logger.warn("Ref ask failed", { userId, kind, targetId, status });
    await recordTry({
      userId,
      kind,
      targetId,
      now,
      nextTryAt: refused ? retryAfter(now) : now,
    });
    return null;
  }

  const parsed = refsCreateResponseSchema.safeParse(answer);
  const match = parsed.success
    ? parsed.data.refs.find(
        (ref) => ref.kind === kind && ref.target_id === targetId,
      )
    : undefined;
  if (!match) {
    logger.warn("Ref answer refused", { userId, kind, targetId });
    await recordTry({
      userId,
      kind,
      targetId,
      now,
      nextTryAt: retryAfter(now),
    });
    return null;
  }
  return storeRefAnswer({ userId, kind, targetId, ref: match.ref, now });
}

function retryAfter(now: Date) {
  return new Date(now.getTime() + REF_RETRY_AFTER_MS);
}

// Stores an answered id. The tool and the job may store the same id for the
// same thing at the same moment: one row, no error. A later failed try or
// second answer never overwrites a stored id. An id this User already holds
// for another thing is refused without its title.
async function storeRefAnswer({
  userId,
  kind,
  targetId,
  ref,
  now,
}: {
  userId: string;
  kind: StoredRefKind;
  targetId: string;
  ref: string;
  now: Date;
}): Promise<string | null> {
  try {
    await prisma.ref.create({
      data: {
        userId,
        kind,
        targetId,
        shortId: ref,
        alias: false,
        lastTryAt: now,
        nextTryAt: now,
      },
    });
    return ref;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }

  const own = await prisma.ref.findFirst({
    where: { userId, kind, targetId, alias: false },
    select: { id: true, shortId: true },
  });
  if (own?.shortId) return own.shortId;

  const held = await prisma.ref.findFirst({
    where: { userId, shortId: ref },
    select: { id: true },
  });
  if (held) {
    logger.warn("Ref id already held for another thing", {
      userId,
      kind,
      targetId,
    });
    await recordTry({
      userId,
      kind,
      targetId,
      now,
      nextTryAt: retryAfter(now),
    });
    return null;
  }

  if (own) {
    try {
      const { count } = await prisma.ref.updateMany({
        where: { id: own.id, shortId: null },
        data: { shortId: ref, lastTryAt: now, nextTryAt: now },
      });
      if (count > 0) return ref;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      await recordTry({
        userId,
        kind,
        targetId,
        now,
        nextTryAt: retryAfter(now),
      });
      return null;
    }
    const again = await prisma.ref.findFirst({
      where: { id: own.id },
      select: { shortId: true },
    });
    return again?.shortId ?? null;
  }

  // The row is gone (a merge raced the ask): try once more.
  try {
    await prisma.ref.create({
      data: {
        userId,
        kind,
        targetId,
        shortId: ref,
        alias: false,
        lastTryAt: now,
        nextTryAt: now,
      },
    });
    return ref;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const again = await prisma.ref.findFirst({
      where: { userId, kind, targetId, alias: false },
      select: { shortId: true },
    });
    return again?.shortId ?? null;
  }
}

// Records a try that ended without a stored id, never touching a stored one.
async function recordTry({
  userId,
  kind,
  targetId,
  now,
  nextTryAt,
}: {
  userId: string;
  kind: StoredRefKind;
  targetId: string;
  now: Date;
  nextTryAt: Date;
}) {
  try {
    await prisma.ref.create({
      data: {
        userId,
        kind,
        targetId,
        shortId: null,
        alias: false,
        lastTryAt: now,
        nextTryAt,
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    await prisma.ref.updateMany({
      where: { userId, kind, targetId, alias: false, shortId: null },
      data: { lastTryAt: now, nextTryAt },
    });
  }
}
