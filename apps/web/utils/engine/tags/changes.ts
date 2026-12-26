import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, putTagOn, takeTagOff } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import type { TagTarget } from "@/utils/engine/tags/places";
import type { TagTargets } from "@/utils/engine/types";
import type { EngineTagChange } from "@/generated/prisma/client";

const logger = createScopedLogger("engine-tags");

export type TagState = "on" | "suggested" | "off";

const LEASE_MS = 30_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CHUNK = 500;
const MAX_ROUNDS = 5;

export type TagWish = {
  target: TagTarget;
  tagId: string;
  state: TagState;
  // Sent first: a refused suggestion comes back as on, then as suggested.
  prelude?: TagState;
};

// One row per place and tag; the newest press wins and raises the revision.
// Nothing here waits for the engine.
export async function queueTagChanges({
  personId,
  wishes,
  now = new Date(),
}: {
  personId: string;
  wishes: TagWish[];
  now?: Date;
}) {
  for (const w of wishes) {
    const key = {
      connectionId: w.target.connectionId,
      refKind: w.target.refKind,
      ref: w.target.ref,
      tagId: w.tagId,
    };
    await prisma.engineTagChange.upsert({
      where: { connectionId_refKind_ref_tagId: key },
      create: {
        ...key,
        personId,
        state: w.state,
        prelude: w.prelude ?? null,
        nextTryAt: now,
        createdAt: now,
      },
      update: {
        state: w.state,
        prelude: w.prelude ?? null,
        revision: { increment: 1 },
        tries: 0,
        createdAt: now,
      },
    });
  }
}

// Sends what waits for these places. Only one send per row is in flight (a
// lease on nextTryAt); a press that comes meanwhile raises the revision and
// is sent by the same loop afterwards, so the last press is the one the
// engine ends with, whatever order the answers come in.
export async function sendTagChanges({
  subject,
  connectionIds,
  refs,
  now = () => new Date(),
}: {
  subject: EngineClaimSubject;
  connectionIds?: string[];
  refs?: string[];
  now?: () => Date;
}) {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const claimed = await claim({ subject, connectionIds, refs, now: now() });
    if (claimed.length === 0) return;
    await sendClaimed(subject, claimed, now);
  }
}

// The cron's part: rows whose time has come, for every person.
export async function sendDueTagChanges(now = new Date(), limit = 200) {
  const old = await prisma.engineTagChange.findMany({
    where: { createdAt: { lt: new Date(now.getTime() - MAX_AGE_MS) } },
    select: { connectionId: true, ref: true, tagId: true },
    take: limit,
  });
  if (old.length) {
    await prisma.engineTagChange.deleteMany({
      where: {
        OR: old.map((r) => ({
          connectionId: r.connectionId,
          ref: r.ref,
          tagId: r.tagId,
        })),
        createdAt: { lt: new Date(now.getTime() - MAX_AGE_MS) },
      },
    });
    logger.warn("Tag changes dropped after a week", {
      count: old.length,
      ids: old.slice(0, 20).map((r) => `${r.connectionId}/${r.tagId}`),
    });
  }
  const due = await prisma.engineTagChange.findMany({
    where: { nextTryAt: { lte: now } },
    select: { personId: true },
    distinct: ["personId"],
    take: limit,
  });
  let people = 0;
  for (const { personId } of due) {
    const person = await prisma.enginePerson.findFirst({
      where: { id: personId, retiredAt: null },
    });
    if (!person) {
      await prisma.engineTagChange.deleteMany({ where: { personId } });
      continue;
    }
    await sendTagChanges({
      subject: { personId, orgId: person.orgId },
      now: () => now,
    });
    people++;
  }
  return { people };
}

async function claim({
  subject,
  connectionIds,
  refs,
  now,
}: {
  subject: EngineClaimSubject;
  connectionIds?: string[];
  refs?: string[];
  now: Date;
}) {
  const where = {
    personId: subject.personId,
    nextTryAt: { lte: now },
    connection: { retiredAt: null },
    ...(connectionIds && { connectionId: { in: connectionIds } }),
    ...(refs && { ref: { in: refs } }),
  };
  const leaseUntil = new Date(
    now.getTime() + LEASE_MS + Math.floor(Math.random() * 1000),
  );
  const rows = await prisma.engineTagChange.findMany({ where, take: 2000 });
  if (rows.length === 0) return [];
  // The conditional update is the claim: a row someone else has leased since
  // the read no longer matches.
  await prisma.engineTagChange.updateMany({
    where: {
      personId: subject.personId,
      nextTryAt: { lte: now },
      OR: rows.map((r) => ({
        connectionId: r.connectionId,
        refKind: r.refKind,
        ref: r.ref,
        tagId: r.tagId,
      })),
    },
    data: { nextTryAt: leaseUntil },
  });
  return await prisma.engineTagChange.findMany({
    where: {
      personId: subject.personId,
      nextTryAt: leaseUntil,
      OR: rows.map((r) => ({
        connectionId: r.connectionId,
        refKind: r.refKind,
        ref: r.ref,
        tagId: r.tagId,
      })),
    },
  });
}

async function sendClaimed(
  subject: EngineClaimSubject,
  rows: EngineTagChange[],
  now: () => Date,
) {
  const groups = new Map<string, EngineTagChange[]>();
  for (const row of rows) {
    const key = `${row.connectionId}|${row.tagId}|${row.prelude ?? ""}|${row.state}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += CHUNK) {
      await sendGroup(subject, group.slice(i, i + CHUNK), now);
    }
  }
}

async function sendGroup(
  subject: EngineClaimSubject,
  rows: EngineTagChange[],
  now: () => Date,
) {
  const { tagId, state, prelude } = rows[0];
  const targets = toTargets(rows);
  try {
    if (prelude) await callEngine(subject, tagId, prelude, targets);
    const missing = await callEngine(subject, tagId, state, targets);
    const absent = new Set(
      [
        ...(missing?.items ?? []).map((m) => `item|${m.item_id}`),
        ...(missing?.threads ?? []).map((m) => `thread|${m.thread}`),
      ].map((k) => k),
    );
    const done = rows.filter((r) => !absent.has(`${r.refKind}|${r.ref}`));
    const notYet = rows.filter((r) => absent.has(`${r.refKind}|${r.ref}`));
    await finish(done);
    await retryLater(notYet, now());
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404) {
      await prisma.engineTagChange.deleteMany({
        where: { personId: subject.personId, tagId },
      });
      return;
    }
    logger.warn("Tag change not sent", {
      status: error instanceof EngineHttpError ? error.status : "error",
      count: rows.length,
    });
    await retryLater(rows, now());
  }
}

// Done: the row goes unless a newer press replaced it meanwhile.
async function finish(rows: EngineTagChange[]) {
  for (const r of rows) {
    const { count } = await prisma.engineTagChange.deleteMany({
      where: {
        connectionId: r.connectionId,
        refKind: r.refKind,
        ref: r.ref,
        tagId: r.tagId,
        revision: r.revision,
      },
    });
    // A newer press: free the lease so the loop sends it now.
    if (count === 0)
      await prisma.engineTagChange.updateMany({
        where: {
          connectionId: r.connectionId,
          refKind: r.refKind,
          ref: r.ref,
          tagId: r.tagId,
        },
        data: { nextTryAt: new Date(0) },
      });
  }
}

async function retryLater(rows: EngineTagChange[], now: Date) {
  for (const r of rows) {
    const delay = Math.min(60 * 60_000, 30_000 * 2 ** Math.min(r.tries, 7));
    await prisma.engineTagChange.updateMany({
      where: {
        connectionId: r.connectionId,
        refKind: r.refKind,
        ref: r.ref,
        tagId: r.tagId,
        revision: r.revision,
      },
      data: {
        tries: { increment: 1 },
        nextTryAt: new Date(now.getTime() + delay),
      },
    });
    // A newer press arrived while this one was being sent: send it now.
    await prisma.engineTagChange.updateMany({
      where: {
        connectionId: r.connectionId,
        refKind: r.refKind,
        ref: r.ref,
        tagId: r.tagId,
        revision: { not: r.revision },
      },
      data: { nextTryAt: new Date(0) },
    });
  }
}

function toTargets(rows: EngineTagChange[]) {
  const connection_id = rows[0].connectionId;
  const items = rows
    .filter((r) => r.refKind === "item")
    .map((r) => ({ connection_id, item_id: r.ref }));
  const threads = rows
    .filter((r) => r.refKind === "thread")
    .map((r) => ({ connection_id, thread: r.ref }));
  return {
    ...(items.length && { items }),
    ...(threads.length && { threads }),
  } as TagTargets;
}

async function callEngine(
  subject: EngineClaimSubject,
  tagId: string,
  state: string,
  targets: TagTargets,
) {
  if (state === "off")
    return (await takeTagOff(subject, tagId, targets)).missing;
  return (
    await putTagOn(subject, tagId, {
      ...targets,
      ...(state === "suggested" && { suggested: true }),
    })
  ).missing;
}
