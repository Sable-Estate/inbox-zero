import { randomInt } from "node:crypto";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, putTagOn, takeTagOff } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import type { TagTarget } from "@/utils/engine/tags/places";
import type { TagTargets } from "@/utils/engine/types";
import type { EngineTagChange } from "@/generated/prisma/client";

const logger = createScopedLogger("engine-tags");

export type TagState = "on" | "suggested" | "off";

// Longer than the slowest send (three calls of 15 s) so that a lease never
// ends while its send is still running.
const LEASE_MS = 120_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CHUNK = 500;
const MAX_ROUNDS = 5;
const MAX_BACKOFF_MS = 60 * 60_000;

export type TagRef = Pick<TagTarget, "connectionId" | "refKind" | "ref">;

export type TagWish = {
  target: TagRef;
  tagId: string;
  state: TagState;
  // Sent first, in this order: a refused suggestion comes back as on, off
  // (which clears the refusal), then suggested.
  prelude?: "on,off";
};

export type TagClock = Date | (() => Date);

// One row per place and tag; the newest press wins and takes a new revision.
// Nothing here waits for the engine.
export async function queueTagChanges({
  personId,
  wishes,
  clock = () => new Date(),
}: {
  personId: string;
  wishes: TagWish[];
  clock?: TagClock;
}) {
  const now = readClock(clock);
  for (const w of wishes) {
    const key = {
      connectionId: w.target.connectionId,
      refKind: w.target.refKind,
      ref: w.target.ref,
      tagId: w.tagId,
    };
    const revision = randomInt(1, 2_000_000_000);
    await prisma.engineTagChange.upsert({
      where: { connectionId_refKind_ref_tagId: key },
      create: {
        ...key,
        personId,
        state: w.state,
        prelude: w.prelude ?? null,
        revision,
        nextTryAt: now,
        createdAt: now,
      },
      // The lease of a send that is running is left alone; a press is due now.
      update: {
        state: w.state,
        prelude: w.prelude ?? null,
        revision,
        tries: 0,
        nextTryAt: now,
        createdAt: now,
      },
    });
  }
}

// What was pressed and has not gone yet is forgotten: the places are as they
// were before the press (an Undo of a press the engine never saw).
export async function dropWaitingChanges({
  personId,
  targets,
  tagId,
}: {
  personId: string;
  targets: TagRef[];
  tagId: string;
}) {
  if (targets.length === 0) return;
  await prisma.engineTagChange.deleteMany({
    where: {
      personId,
      tagId,
      OR: targets.map((t) => ({
        connectionId: t.connectionId,
        refKind: t.refKind,
        ref: t.ref,
      })),
    },
  });
}

// Sends what waits for these places. Only one send per row is in flight (a
// lease); a press that comes meanwhile takes a new revision and is sent by the
// same loop afterwards, so the last press is the one the engine ends with,
// whatever order the answers come in.
export async function sendTagChanges({
  subject,
  connectionIds,
  refs,
  clock = () => new Date(),
}: {
  subject: EngineClaimSubject;
  connectionIds?: string[];
  refs?: string[];
  clock?: TagClock;
}) {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const due = await findDue({ subject, connectionIds, refs, clock });
    if (due.length === 0) return;
    let sent = false;
    for (const chunk of chunksOf(due)) {
      // Claimed just before its own call, with a clock that is read again.
      const claimed = await claim(chunk, clock);
      if (claimed.length === 0) continue;
      sent = true;
      await sendGroup(subject, claimed, clock);
    }
    if (!sent) return;
  }
}

// The cron's part: rows whose time has come, for every person.
export async function sendDueTagChanges(clock: TagClock = () => new Date()) {
  const now = readClock(clock);
  const expired = new Date(now.getTime() - MAX_AGE_MS);
  const old = await prisma.engineTagChange.findMany({
    where: { createdAt: { lt: expired } },
    select: { connectionId: true, ref: true, tagId: true },
    take: 200,
  });
  if (old.length) {
    await prisma.engineTagChange.deleteMany({
      where: {
        createdAt: { lt: expired },
        OR: old.map((r) => ({
          connectionId: r.connectionId,
          ref: r.ref,
          tagId: r.tagId,
        })),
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
    take: 200,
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
      clock,
    });
    people++;
  }
  return { people };
}

async function findDue({
  subject,
  connectionIds,
  refs,
  clock,
}: {
  subject: EngineClaimSubject;
  connectionIds?: string[];
  refs?: string[];
  clock: TagClock;
}) {
  const now = readClock(clock);
  return await prisma.engineTagChange.findMany({
    where: {
      personId: subject.personId,
      nextTryAt: { lte: now },
      OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      connection: { retiredAt: null },
      ...(connectionIds && { connectionId: { in: connectionIds } }),
      ...(refs && { ref: { in: refs } }),
    },
    orderBy: { createdAt: "asc" },
    take: 2000,
  });
}

function chunksOf(rows: EngineTagChange[]) {
  const groups = new Map<string, EngineTagChange[]>();
  for (const row of rows) {
    const key = `${row.connectionId}|${row.tagId}|${row.prelude ?? ""}|${row.state}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const chunks: EngineTagChange[][] = [];
  for (const group of groups.values())
    for (let i = 0; i < group.length; i += CHUNK)
      chunks.push(group.slice(i, i + CHUNK));
  return chunks;
}

// The conditional update is the claim: a row that someone else has leased since
// it was read no longer matches.
async function claim(rows: EngineTagChange[], clock: TagClock) {
  const now = readClock(clock);
  const leaseUntil = new Date(
    now.getTime() + LEASE_MS + Math.floor(Math.random() * 1000),
  );
  const keys = rows.map((r) => ({
    connectionId: r.connectionId,
    refKind: r.refKind,
    ref: r.ref,
    tagId: r.tagId,
  }));
  await prisma.engineTagChange.updateMany({
    where: {
      OR: keys,
      nextTryAt: { lte: now },
      AND: [{ OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }],
    },
    data: { leaseUntil },
  });
  return await prisma.engineTagChange.findMany({
    where: { OR: keys, leaseUntil },
  });
}

async function sendGroup(
  subject: EngineClaimSubject,
  rows: EngineTagChange[],
  clock: TagClock,
) {
  const { tagId, state, prelude } = rows[0];
  const targets = toTargets(rows);
  try {
    if (prelude)
      for (const step of prelude.split(",") as TagState[])
        await callEngine(subject, tagId, step, targets);
    const missing = await callEngine(
      subject,
      tagId,
      state as TagState,
      targets,
    );
    const absent = new Set([
      ...(missing?.items ?? []).map((m) => `item|${m.item_id}`),
      ...(missing?.threads ?? []).map((m) => `thread|${m.thread}`),
    ]);
    const key = (r: EngineTagChange) => `${r.refKind}|${r.ref}`;
    await finish(
      rows.filter((r) => !absent.has(key(r))),
      clock,
    );
    // Not there yet (mail of the last minutes): the row stays for a later try.
    await retryLater(
      rows.filter((r) => absent.has(key(r))),
      clock,
    );
  } catch (error) {
    // Only the engine's own "not found" says that the tag is gone; a proxy or
    // a deploy that answers 404 for a moment must not drop what people did.
    if (
      error instanceof EngineHttpError &&
      error.status === 404 &&
      error.code === "not_found"
    ) {
      await prisma.engineTagChange.deleteMany({
        where: { personId: subject.personId, tagId },
      });
      return;
    }
    logger.warn("Tag change not sent", {
      status: error instanceof EngineHttpError ? error.status : "error",
      count: rows.length,
    });
    await retryLater(rows, clock);
  }
}

// Done: the row goes unless a newer press replaced it meanwhile.
async function finish(rows: EngineTagChange[], clock: TagClock) {
  for (const r of rows) {
    const { count } = await prisma.engineTagChange.deleteMany({
      where: { ...keyOf(r), revision: r.revision },
    });
    // A newer press: free the lease so the loop sends it now.
    if (count === 0) await release(r, clock);
  }
}

async function retryLater(rows: EngineTagChange[], clock: TagClock) {
  const now = readClock(clock);
  for (const r of rows) {
    const delay = Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** Math.min(r.tries, 7));
    const { count } = await prisma.engineTagChange.updateMany({
      where: { ...keyOf(r), revision: r.revision },
      data: {
        tries: { increment: 1 },
        nextTryAt: new Date(now.getTime() + delay),
        leaseUntil: null,
      },
    });
    if (count === 0) await release(r, clock);
  }
}

// A newer press took the row over while this one was sent: it is due now.
function release(r: EngineTagChange, clock: TagClock) {
  return prisma.engineTagChange.updateMany({
    where: { ...keyOf(r), revision: { not: r.revision } },
    data: { leaseUntil: null, nextTryAt: readClock(clock) },
  });
}

function keyOf(r: EngineTagChange) {
  return {
    connectionId: r.connectionId,
    refKind: r.refKind,
    ref: r.ref,
    tagId: r.tagId,
  };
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
  state: TagState,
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

function readClock(clock: TagClock) {
  return typeof clock === "function" ? clock() : clock;
}
