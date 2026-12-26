import type { Prisma, ProjectItem } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  confirmRemovedCopies,
  createShare,
  deleteSubject,
  EngineHttpError,
  getSubject,
  removedCopies,
  removeShare,
  sharesMine,
} from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { isUniqueViolation } from "@/utils/engine/identity";
import { PDS_MAX_FILE_BYTES } from "@/utils/mcp/pds";
import { runLane } from "@/utils/engine/outbox";
import { DUE } from "@/utils/engine/mail/pass-types";
import { runMailReader } from "@/utils/engine/mail/reader";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
import {
  ContentUnavailableError,
  contentError,
  readItemContent,
  type Content,
} from "@/utils/projects/content";

const logger = createScopedLogger("projects-worker");

const LEASE_MS = 5 * 60 * 1000;
const GIVE_UP_MS = 24 * 60 * 60 * 1000;
const PART_BYTES = 1024 * 1024;
const CONFIRM_CHUNK = 200;
const WORKER_BUDGET_MS = 40_000;
const BATCH = 20;
const LEAVER_BUDGET_MS = 20_000;
const MAX_REMOVAL_TRIES = 6;
const STUCK_TRIES = 3;

// waiting -> shared -> stored -> ready; failed can be tried again.
const NEXT: Record<string, string[]> = {
  waiting: ["shared", "failed"],
  shared: ["stored", "failed"],
  stored: ["ready", "failed", "shared"],
  failed: ["waiting", "shared"],
};

export type WorkerDeps = {
  readContent?: (row: ProjectItem) => Promise<Content>;
  kick?: (row: ProjectItem, clock: RunClock) => Promise<void>;
};

// The one worker of adding, removing and confirming. Runs right after a click
// and from the minute cron; every step can be repeated, so a stop anywhere is
// finished by the next run.
export async function runProjectWorker(
  {
    budgetMs = WORKER_BUDGET_MS,
    ...deps
  }: { budgetMs?: number } & WorkerDeps = {},
  clock: RunClock = createRunClock(new Date(), undefined, budgetMs),
) {
  if (!getEngineConfig()) return { engine: "off" as const };
  const summary = {
    engine: "on" as const,
    advanced: 0,
    removed: 0,
    confirmed: 0,
  };
  try {
    summary.removed += await finishRemovals(clock);
    summary.confirmed += await sweepRemovedCopies(clock);
    summary.advanced += await advanceItems(clock, deps);
  } catch (error) {
    logger.error("Project worker stopped", {
      error: error instanceof Error ? error.name : "error",
    });
  }
  return summary;
}

async function advanceItems(clock: RunClock, deps: WorkerDeps) {
  let advanced = 0;
  const seen = new Set<string>();
  while (!clock.expired()) {
    const now = clock.now();
    const rows = await prisma.projectItem.findMany({
      where: {
        hiddenAt: null,
        id: { notIn: [...seen] },
        nextTryAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
        AND: [
          {
            OR: [
              { state: { in: ["waiting", "shared", "stored"] } },
              {
                state: "failed",
                shareId: { not: null },
                failReason: {
                  in: [...GONE_REASONS, "withdraw_failed"],
                },
              },
            ],
          },
        ],
      },
      orderBy: { nextTryAt: "asc" },
      take: BATCH,
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      if (clock.expired()) return advanced;
      if (await advance(row, clock, deps)) advanced++;
      else seen.add(row.id);
    }
  }
  return advanced;
}

class LeaseLost extends Error {}

async function shareIsUnnamed(shareId: string) {
  return (await prisma.projectItem.count({ where: { shareId } })) === 0;
}

const GONE_REASONS = ["deleted", "too_large", "unlinked", "timeout"] as const;

async function advance(row: ProjectItem, clock: RunClock, deps: WorkerDeps) {
  const now = clock.now();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const lease = { until: leaseUntil };
  // A long copy keeps its lease; one that lost it must stop writing.
  const extend = async () => {
    const next = new Date(clock.now().getTime() + LEASE_MS);
    const { count } = await prisma.projectItem.updateMany({
      where: { id: row.id, leaseUntil: lease.until },
      data: { leaseUntil: next },
    });
    if (count === 0) throw new LeaseLost();
    lease.until = next;
  };
  const { count } = await prisma.projectItem.updateMany({
    where: {
      id: row.id,
      state: row.state,
      hiddenAt: null,
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    data: { leaseUntil },
  });
  if (count === 0) return false;
  try {
    if (row.state === "failed") return await dropGoneShare(row);
    if (now.getTime() - row.createdAt.getTime() > GIVE_UP_MS) {
      await moveTo(row, "failed", { failReason: "timeout" });
      return true;
    }
    const person = await prisma.enginePerson.findFirst({
      where: { id: row.personId, retiredAt: null },
    });
    if (!person) return await adderIsGone(row);
    const claim = { personId: person.id, orgId: person.orgId };
    switch (row.state) {
      case "waiting":
        return await stepShare(row, claim, clock, deps);
      case "shared":
        return await stepStore(row, clock, deps, extend);
      case "stored":
        return await stepCheck(row, claim, clock);
    }
    return false;
  } catch (error) {
    // Another worker has the row now and is doing it. A copy that no row names
    // any more (removed and confirmed meanwhile) is nobody's to keep.
    if (error instanceof LeaseLost) {
      if (row.shareId && (await shareIsUnnamed(row.shareId)))
        await prisma.projectCopy.deleteMany({
          where: { shareId: row.shareId },
        });
      return false;
    }
    // One row that cannot be done must never hold up the others.
    logger.warn("Adding stopped; it will be tried again", {
      error: error instanceof Error ? error.name : "error",
    });
    await later(row, clock);
    return false;
  } finally {
    await prisma.projectItem.updateMany({
      where: { id: row.id, leaseUntil: lease.until },
      data: { leaseUntil: null },
    });
  }
}

// The person left the company or was erased. A copy that is stored stays as it
// is (the engine keeps or erases the share itself, and the sweep follows);
// what was not finished is dropped.
async function adderIsGone(row: ProjectItem) {
  if (row.state === "stored") {
    await moveTo(row, "ready", {});
    return true;
  }
  if (row.shareId)
    await prisma.projectCopy.deleteMany({ where: { shareId: row.shareId } });
  await prisma.projectItem.deleteMany({ where: { id: row.id } });
  return false;
}

type Claim = { personId: string; orgId: string };

// b: ask for the share; a repeat gives the same share id. An item the engine
// does not know yet is brought into its index at once and asked for again.
async function stepShare(
  row: ProjectItem,
  claim: Claim,
  clock: RunClock,
  deps: WorkerDeps,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const share = await createShare(claim, row.projectId, {
        connection_id: row.connectionId,
        item_id: row.itemId,
      });
      const moved = await moveTo(row, "shared", {
        shareId: share.id,
        tries: 0,
      });
      if (moved === 0) {
        // The row went meanwhile: nobody must be left with a share.
        await removeShare(claim, share.id).catch(() => undefined);
        return false;
      }
      return true;
    } catch (error) {
      if (!(error instanceof EngineHttpError)) throw error;
      if (error.status === 403 || error.status === 400) {
        await moveTo(row, "failed", { failReason: "refused" });
        return false;
      }
      if (error.status !== 404) break;
      if (await projectIsGone(claim, row.projectId)) {
        await prisma.projectItem.deleteMany({ where: { id: row.id } });
        return false;
      }
      if (attempt === 0) await (deps.kick ?? kickIndexing)(row, clock);
    }
  }
  await later(row, clock);
  return false;
}

// c: read the content as the adder and store it under the share id.
async function stepStore(
  row: ProjectItem,
  clock: RunClock,
  deps: WorkerDeps,
  extend: () => Promise<void>,
) {
  const shareId = row.shareId as string;
  let content: Content | undefined;
  let size: number | null = null;
  try {
    content = await (deps.readContent ?? readItemContent)(row);
    const fresh = await prisma.projectItem.findUnique({
      where: { id: row.id },
    });
    // Removed while the content was read: removing finishes it, nothing is stored.
    if (!fresh || fresh.hiddenAt) {
      await closeContent(content);
      return false;
    }
    size = await writeCopy(shareId, content, extend);
  } catch (error) {
    await closeContent(content);
    if (error instanceof LeaseLost) throw error;
    // The row may be another worker's by now; then nothing below is ours to do.
    await extend();
    const unavailable = contentError(error);
    if (unavailable instanceof ContentUnavailableError) {
      if (
        (await moveTo(row, "failed", { failReason: unavailable.reason })) === 0
      )
        return false;
      await dropGoneShare({
        ...row,
        state: "failed",
        failReason: unavailable.reason,
      });
      return false;
    }
    logger.warn("Reading content failed", {
      error: error instanceof Error ? error.name : "error",
    });
    await later(row, clock);
    return false;
  }
  await extend();
  const now = await prisma.projectItem.findUnique({ where: { id: row.id } });
  if (!now) {
    await prisma.projectCopy.deleteMany({ where: { shareId } });
    return false;
  }
  // Removed while it was written: removing finishes it; after an Undo it is
  // stored again.
  if (now.hiddenAt) return false;
  // A mail stored once before has had its attachments listed; one the person
  // took out meanwhile stays out.
  if (content.kind === "email" && row.title === null)
    await addAttachmentRows(row, content);
  // The row is gone when the share was removed and confirmed meanwhile.
  const moved = await moveTo(row, "stored", {
    ...displayFields(content, size),
    tries: 0,
  });
  if (moved === 0) {
    await prisma.projectCopy.deleteMany({ where: { shareId } });
    return false;
  }
  return true;
}

// d: ask again whether the share still exists; e: only now ready.
async function stepCheck(row: ProjectItem, claim: Claim, clock: RunClock) {
  const shareId = row.shareId as string;
  try {
    if (await shareStillExists(claim, row.projectId, shareId)) {
      // Only a copy that is complete here may be called ready.
      const complete = await prisma.projectCopy.findFirst({
        where: { shareId, complete: true },
        select: { shareId: true },
      });
      if (!complete) {
        await moveTo(row, "shared", {});
        return true;
      }
      await moveTo(row, "ready", {});
      return true;
    }
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
    await later(row, clock);
    return false;
  }
  await prisma.projectCopy.deleteMany({ where: { shareId } });
  if ((await leaveReason(row)) === "unknown") await later(row, clock);
  return false;
}

// The share vanished while the item was being added: the adder is told, with
// the reason, instead of the row disappearing. When the project itself is
// gone there is nothing left to tell.
async function leaveReason(row: ProjectItem): Promise<"settled" | "unknown"> {
  const claim = await prisma.enginePerson.findFirst({
    where: { id: row.personId, retiredAt: null },
  });
  let gone = !claim;
  if (claim) {
    try {
      gone = await projectIsGone(
        { personId: claim.id, orgId: claim.orgId },
        row.projectId,
      );
    } catch (error) {
      // The engine did not answer clearly: the row stays as it is and the next
      // run asks again.
      if (!(error instanceof EngineHttpError)) throw error;
      return "unknown";
    }
  }
  if (gone) {
    await prisma.projectItem.deleteMany({ where: { id: row.id } });
    return "settled";
  }
  await prisma.projectItem.updateMany({
    where: { id: row.id, hiddenAt: null },
    data: { state: "failed", failReason: "removed", shareId: null },
  });
  await prisma.projectItem.deleteMany({
    where: { id: row.id, hiddenAt: { not: null } },
  });
  return "settled";
}

// A person who has left the project cannot read it any more, but still sees
// their own shares.
async function shareStillExists(
  claim: Claim,
  projectId: string,
  shareId: string,
) {
  try {
    const detail = await getSubject(claim, projectId);
    if (detail.copies.some((c) => c.id === shareId)) return true;
  } catch (error) {
    if (!(error instanceof EngineHttpError) || error.status !== 404)
      throw error;
  }
  const mine = await sharesMine(claim);
  return mine.copies.some((c) => c.id === shareId);
}

// A share whose content cannot be had is withdrawn; the adder is told why. An
// engine that keeps refusing for a day is asked once a day from then on: the
// row says the copy could not be taken back, but keeps the share's id so that
// nobody makes a second one.
export async function dropGoneShare(row: ProjectItem) {
  if (!row.shareId) return false;
  // As the person who made the share, not whoever holds the row now (two
  // sign-ins that became one): a refusal is not proof that it is gone.
  const result = await withdraw(row);
  const now = Date.now();
  if (result === "done" || result === "gone") {
    const { count } = await prisma.projectItem.updateMany({
      where: { id: row.id, state: "failed" },
      data: {
        shareId: null,
        standingSince: null,
        ...(row.failReason === "withdraw_failed" ||
        row.failReason === "removal_failed"
          ? { failReason: "removed" }
          : {}),
      },
    });
    if (count > 0)
      await prisma.projectCopy.deleteMany({ where: { shareId: row.shareId } });
    return true;
  }
  if (row.standingSince && now - row.standingSince.getTime() > GIVE_UP_MS) {
    const { count } = await prisma.projectItem.updateMany({
      where: { id: row.id, state: "failed" },
      data: {
        failReason: "withdraw_failed",
        nextTryAt: new Date(now + GIVE_UP_MS),
      },
    });
    if (count > 0)
      await prisma.projectCopy.deleteMany({ where: { shareId: row.shareId } });
    return false;
  }
  await prisma.projectItem.updateMany({
    where: { id: row.id, state: "failed" },
    data: {
      nextTryAt: new Date(now + 30_000),
      ...(row.standingSince ? {} : { standingSince: new Date(now) }),
    },
  });
  return false;
}

// Writes the copy and returns the size of a file. A file is written one part
// as it arrives; the copy only counts as complete once the last part is in, so
// a stop in the middle leaves nothing that could be shown.
// A download that is not going to be written is closed, not left open.
async function closeContent(content: Content | undefined) {
  if (content?.kind !== "file" || content.data instanceof Uint8Array) return;
  await content.data.cancel().catch(() => undefined);
}

async function writeCopy(
  shareId: string,
  content: Content,
  extend: () => Promise<void>,
) {
  await extend();
  await prisma.projectCopy.deleteMany({ where: { shareId } });
  await prisma.projectCopy.create({
    data: {
      shareId,
      kind: content.kind,
      meta: withoutNul(content.meta) as Prisma.InputJsonValue,
      html: content.kind === "email" ? withoutNul(content.html) : null,
      text: content.kind === "email" ? withoutNul(content.text) : null,
    },
  });
  let size: number | null = null;
  try {
    if (content.kind === "email") {
      if (content.inline.length > 0) {
        await prisma.projectCopyPart.createMany({
          data: content.inline.map((p) => ({
            shareId,
            kind: "inline",
            name: p.cid,
            seq: 0,
            mime: p.mime,
            data: new Uint8Array(p.data),
          })),
          skipDuplicates: true,
        });
      }
    } else {
      size = 0;
      let seq = 0;
      for await (const part of partsOf(content.data)) {
        size += part.length;
        if (size > PDS_MAX_FILE_BYTES)
          throw new ContentUnavailableError("too_large");
        await extend();
        await prisma.projectCopyPart.create({
          data: {
            shareId,
            kind: "file",
            name: "",
            seq: seq++,
            mime: content.meta.mime,
            data: new Uint8Array(part),
          },
        });
      }
    }
    await extend();
    await prisma.projectCopy.update({
      where: { shareId },
      data: {
        complete: true,
        ...(size === null
          ? {}
          : {
              meta: withoutNul({
                ...content.meta,
                size,
              }) as Prisma.InputJsonValue,
            }),
      },
    });
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    // Still ours? Otherwise this error is not ours to act on either.
    await extend();
    await prisma.projectCopy.deleteMany({ where: { shareId } });
    throw error;
  }
  return size;
}

// Cuts a file into rows of PART_BYTES without holding more than one row and
// the chunk being read.
async function* partsOf(data: Buffer | ReadableStream<Uint8Array>) {
  if (data instanceof Uint8Array) {
    for (let at = 0; at < data.length; at += PART_BYTES)
      yield Buffer.from(data.subarray(at, at + PART_BYTES));
    return;
  }
  const reader = data.getReader();
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending.push(Buffer.from(value));
      pendingBytes += value.byteLength;
      if (pendingBytes < PART_BYTES) continue;
      let all = Buffer.concat(pending, pendingBytes);
      while (all.length >= PART_BYTES) {
        yield all.subarray(0, PART_BYTES);
        all = all.subarray(PART_BYTES);
      }
      pending = all.length > 0 ? [all] : [];
      pendingBytes = all.length;
    }
    if (pendingBytes > 0) yield Buffer.concat(pending, pendingBytes);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// Postgres refuses a NUL character in text; an email may carry one.
function withoutNul<T>(value: T): T {
  if (typeof value === "string") return value.replaceAll("\u0000", "") as T;
  if (value === null || typeof value !== "object") return value;
  return JSON.parse(
    JSON.stringify(value, (_key, v) =>
      typeof v === "string" ? v.replaceAll("\u0000", "") : v,
    ),
  );
}

function displayFields(content: Content, fileSize: number | null) {
  if (content.kind === "email") {
    return {
      title: withoutNul(content.meta.subject),
      threadId: content.threadId,
      sentAt: new Date(content.meta.date),
    };
  }
  return {
    title: withoutNul(content.meta.name),
    mime: content.meta.mime,
    size: BigInt(fileSize ?? content.meta.size),
  };
}

// Attachments come along as items of their own, named after the mail.
async function addAttachmentRows(row: ProjectItem, content: Content) {
  if (content.kind !== "email" || content.attachments.length === 0) return;
  const parent = await prisma.projectItem.findFirst({
    where: { id: row.id, hiddenAt: null },
    select: { id: true },
  });
  if (!parent) return;
  // Listed once: an attachment the person took out stays out when the mail is
  // stored again.
  const listed = await prisma.projectItem.count({
    where: {
      personId: row.personId,
      projectId: row.projectId,
      connectionId: row.connectionId,
      itemId: { startsWith: `${row.itemId}/file/` },
      hiddenAt: null,
    },
  });
  if (listed > 0) return;
  await prisma.projectItem.createMany({
    data: content.attachments.map((a, i) => ({
      personId: row.personId,
      projectId: row.projectId,
      connectionId: row.connectionId,
      itemId: `${row.itemId}/file/${i + 1}`,
      source: row.source,
      kind: "file",
      title: withoutNul(a.name),
      mime: a.mime,
      size: BigInt(a.size),
      threadId: content.threadId,
      sentAt: new Date(content.meta.date),
    })),
    skipDuplicates: true,
  });
}

// True when the engine says the project is not there for this person; any
// other engine error is passed on, because it says nothing.
async function projectIsGone(claim: Claim, projectId: string) {
  try {
    await getSubject(claim, projectId);
    return false;
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404) return true;
    throw error;
  }
}

async function moveTo(
  row: ProjectItem,
  to: string,
  data: Prisma.ProjectItemUpdateManyMutationInput,
) {
  if (!NEXT[row.state]?.includes(to))
    throw new Error(`Not a step: ${row.state} -> ${to}`);
  const { count } = await prisma.projectItem.updateMany({
    where: { id: row.id, state: row.state },
    data: { ...data, state: to },
  });
  return count;
}

function later(row: ProjectItem, clock: RunClock) {
  const tries = row.tries + 1;
  const wait = Math.min(15_000 * 2 ** Math.min(tries - 1, 5), 10 * 60_000);
  return prisma.projectItem.updateMany({
    where: { id: row.id },
    data: { tries, nextTryAt: new Date(clock.now().getTime() + wait) },
  });
}

// Brings an item the engine does not know yet into its index at once: the mail
// reader reads it (also when it is older than the first catch-up) and its lane
// sends it.
async function kickIndexing(row: ProjectItem, clock: RunClock) {
  const connection = await prisma.engineConnection.findFirst({
    where: { id: row.connectionId, retiredAt: null },
  });
  if (!connection) return;
  if (connection.source === "gmail" || connection.source === "microsoft_mail") {
    const messageId = row.itemId.split("/file/")[0];
    await prisma.engineMailItem.createMany({
      data: [{ connectionId: connection.id, messageId, due: DUE.changed }],
      skipDuplicates: true,
    });
    await prisma.engineMailItem.updateMany({
      where: { connectionId: connection.id, messageId, version: null },
      data: { due: DUE.changed },
    });
    await runMailReader(connection.id, clock);
  } else {
    await prisma.engineConnection.updateMany({
      where: { id: connection.id, listId: null },
      data: { nextFullListAt: clock.now() },
    });
  }
  await runLane(connection.id, clock);
}

// Items hidden by their remover, and projects hidden by their owner, are told
// to the engine once the minute of Undo has passed.
async function finishRemovals(clock: RunClock, leaver?: string) {
  let done = 0;
  const now = clock.now();
  const rows = await prisma.projectItem.findMany({
    where: {
      hiddenAt: { not: null },
      // A person who is leaving finishes what they asked for now, Undo or not,
      // while their sign-in still works for the engine.
      ...(leaver
        ? { removedBy: leaver }
        : { removeAt: { lte: now }, nextTryAt: { lte: now } }),
    },
    orderBy: { removeAt: "asc" },
    take: 100,
  });
  for (const found of rows) {
    if (clock.expired()) return done;
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    // The lease is taken only while the row is still hidden: an Undo that came
    // first wins, and one that comes after is refused.
    const { count } = await prisma.projectItem.updateMany({
      where: {
        id: found.id,
        hiddenAt: { not: null },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: { leaseUntil },
    });
    if (count === 0) continue;
    // Read again: the share may have been saved after the first look.
    const row = await prisma.projectItem.findUnique({
      where: { id: found.id },
    });
    if (!row) continue;
    const outcome = await settleRemoval(row);
    // Nobody is left who could tell the engine: the item is there again for
    // the others, and the engine's answer decides whether it is shown.
    if (outcome === "unreachable") {
      await liftHide(row);
      continue;
    }
    if (outcome === "standing") {
      const tries = row.tries + 1;
      // The last try is over: the item is shown again, saying that it could
      // not be taken out.
      if (tries >= MAX_REMOVAL_TRIES) {
        await liftHide(row, "removal_failed");
        continue;
      }
      await prisma.projectItem.updateMany({
        where: { id: row.id },
        data: {
          tries,
          leaseUntil: null,
          nextTryAt: new Date(
            now.getTime() + Math.min(30_000 * 2 ** tries, 30 * 60_000),
          ),
        },
      });
      continue;
    }
    if (outcome === "retry") {
      // An answer that never changes is not tried for ever: after a day the
      // item is shown again and says it could not be taken out.
      if (row.hiddenAt && now.getTime() - row.hiddenAt.getTime() > GIVE_UP_MS) {
        await liftHide(row, "removal_failed");
        continue;
      }
      await prisma.projectItem.updateMany({
        where: { id: row.id },
        data: { leaseUntil: null, nextTryAt: new Date(now.getTime() + 60_000) },
      });
      continue;
    }
    await prisma.projectItem.deleteMany({
      where: { id: row.id, hiddenAt: { not: null } },
    });
    done++;
  }
  return done + (await finishProjectRemovals(clock, leaver));
}

// Called before "person_left" (or an erasure) is sent: the person's own
// deletions are finished while the engine still knows them. "later" means
// something is still waiting for the engine, so the leaving must wait too; a
// deletion that nobody could finish for a day is given up (its hide is lifted).
export async function finishRemovalsOfLeaver(
  personId: string,
  clock: RunClock = createRunClock(new Date(), undefined, WORKER_BUDGET_MS),
): Promise<"finished" | "later"> {
  if (!getEngineConfig()) return "finished";
  // One leaver never takes the whole run: the others wait behind them.
  const own = createRunClock(clock.now(), undefined, LEAVER_BUDGET_MS);
  const bounded = {
    now: () => clock.now(),
    expired: () => clock.expired() || own.expired(),
  };
  while (!bounded.expired()) {
    if ((await finishRemovals(bounded, personId)) === 0) break;
  }
  const since = new Date(clock.now().getTime() - GIVE_UP_MS);
  const [items, projects] = await Promise.all([
    prisma.projectItem.count({
      where: { removedBy: personId, hiddenAt: { not: null, gt: since } },
    }),
    prisma.projectHidden.count({
      where: { personId, hiddenAt: { gt: since } },
    }),
  ]);
  return items + projects > 0 ? "later" : "finished";
}

// Called before a person's items move to another person (two sign-ins become
// one): what is not stored yet is read through the old person's connection,
// which the merge retires, so it is finished first. "later" means something
// still waits (the engine or the mailbox is busy), and the merge waits too.
export async function finishAddsOf(
  personId: string,
  deps: WorkerDeps = {},
  clock: RunClock = createRunClock(new Date(), undefined, LEAVER_BUDGET_MS),
): Promise<"finished" | "later"> {
  if (!getEngineConfig()) return "finished";
  const unfinished = {
    personId,
    hiddenAt: null,
    OR: [
      { state: { in: ["waiting", "shared", "stored"] } },
      {
        state: "failed",
        shareId: { not: null },
        failReason: { in: [...GONE_REASONS] },
      },
    ],
  } satisfies Prisma.ProjectItemWhereInput;
  const seen = new Set<string>();
  while (!clock.expired()) {
    const rows = await prisma.projectItem.findMany({
      where: { ...unfinished, id: { notIn: [...seen] } },
      take: BATCH,
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      if (clock.expired()) break;
      // Now, whatever the wait of an earlier try.
      await prisma.projectItem.updateMany({
        where: { id: row.id },
        data: { nextTryAt: clock.now() },
      });
      if (!(await advance(row, clock, deps))) seen.add(row.id);
    }
  }
  // What has been tried again and again and cannot be read (an expired
  // sign-in, a mailbox that does not answer) must not hold the merge for a day:
  // it ends as an item that could not be added, with its reason, and can be
  // added again. Only a copy that waits for its content can be in this state;
  // anything the engine has not answered stays and the merge waits.
  const now = clock.now();
  const stuck = await prisma.projectItem.findMany({
    where: {
      AND: [
        unfinished,
        // Not one that another worker is busy with.
        { OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
      ],
      id: { in: [...seen] },
      state: { in: ["waiting", "shared"] },
      tries: { gte: STUCK_TRIES },
    },
  });
  const answering = new Map<string, boolean>();
  for (const row of stuck) {
    // A copy that has no share yet is stuck for good only when the engine
    // answers: an engine that is down is no reason to fail anyone's item.
    if (row.state === "waiting" && !(await engineAnswers(row, answering)))
      continue;
    if ((await moveTo(row, "failed", { failReason: "unlinked" })) === 0)
      continue;
    await dropGoneShare({ ...row, state: "failed", failReason: "unlinked" });
  }
  const left = await prisma.projectItem.count({ where: unfinished });
  return left > 0 ? "later" : "finished";
}

async function engineAnswers(row: ProjectItem, known: Map<string, boolean>) {
  const key = `${row.personId}|${row.projectId}`;
  const cached = known.get(key);
  if (cached !== undefined) return cached;
  const person = await prisma.enginePerson.findFirst({
    where: { id: row.personId, retiredAt: null },
  });
  let answers = false;
  if (person) {
    try {
      await getSubject(
        { personId: person.id, orgId: person.orgId },
        row.projectId,
      );
      answers = true;
    } catch (error) {
      // The engine's own "no" is an answer too; no answer at all is not.
      answers = error instanceof EngineHttpError && error.status < 500;
    }
  }
  known.set(key, answers);
  return answers;
}

// The item is there again; when it was added again meanwhile, that newer row
// is the one that counts and this one goes.
async function liftHide(row: ProjectItem, failReason?: string) {
  try {
    await prisma.projectItem.updateMany({
      where: { id: row.id },
      data: {
        ...(failReason && { failReason }),
        hiddenAt: null,
        removeAt: null,
        removedBy: null,
        leaseUntil: null,
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    await prisma.projectItem.deleteMany({ where: { id: row.id } });
  }
}

async function settleRemoval(
  row: ProjectItem,
): Promise<"done" | "retry" | "unreachable" | "standing"> {
  if (!row.shareId) return "done";
  // The item was added again and has the same share: only this row goes.
  const sameShare = await prisma.projectItem.count({
    where: { shareId: row.shareId, id: { not: row.id }, hiddenAt: null },
  });
  if (sameShare > 0) return "done";
  const result = await withdraw(row);
  // Nobody was taken for the owner of a share that is not there any more: our
  // bytes go. A share that still stands keeps them while it is tried again.
  if (result === "gone")
    await prisma.projectCopy.deleteMany({ where: { shareId: row.shareId } });
  return result === "gone" ? "done" : result;
}

async function finishProjectRemovals(clock: RunClock, leaver?: string) {
  let done = 0;
  const projects = await prisma.projectHidden.findMany({
    where: leaver ? { personId: leaver } : { removeAt: { lte: clock.now() } },
    orderBy: { removeAt: "asc" },
    take: 20,
  });
  for (const hidden of projects) {
    if (clock.expired()) return done;
    const person = await prisma.enginePerson.findFirst({
      where: { id: hidden.personId, retiredAt: null },
    });
    // The owner is gone and can no longer delete it: the project is there
    // again for the others, who can take it over.
    if (!person) {
      await prisma.projectHidden.deleteMany({
        where: { projectId: hidden.projectId },
      });
      done++;
      continue;
    }
    try {
      await deleteSubject(
        { personId: person.id, orgId: person.orgId },
        hidden.projectId,
      );
    } catch (error) {
      if (!(error instanceof EngineHttpError)) throw error;
      // No longer the owner: the project is shown again as it was.
      if (error.status === 403) {
        await prisma.projectHidden.deleteMany({
          where: { projectId: hidden.projectId },
        });
        done++;
        continue;
      }
      if (error.status !== 404) continue;
    }
    await prisma.projectItem.deleteMany({
      where: { projectId: hidden.projectId, hiddenAt: null, shareId: null },
    });
    await prisma.projectHidden.deleteMany({
      where: { projectId: hidden.projectId },
    });
    done++;
  }
  return done;
}

// The one who removed it asks first; if the engine does not take that, the
// adder does, and any other sign-in of the same user (two sign-ins that became
// one leave the share with the person who made it). "gone": nobody owns a share
// that is listed any more, so there is nothing left to withdraw. "standing":
// the engine still lists it for one of them and did not take the removal.
async function withdraw(
  row: ProjectItem,
): Promise<"done" | "retry" | "gone" | "standing" | "unreachable"> {
  const named = await prisma.enginePerson.findMany({
    where: {
      id: {
        in: [row.removedBy, row.personId].filter((id): id is string =>
          Boolean(id),
        ),
      },
    },
  });
  const ordered = [row.removedBy, row.personId]
    .map((id) => named.find((p) => p.id === id))
    .filter((p): p is (typeof named)[number] => Boolean(p));
  const siblings = await prisma.enginePerson.findMany({
    where: {
      userId: { in: named.map((p) => p.userId) },
      id: { notIn: named.map((p) => p.id) },
    },
    orderBy: [{ retiredAt: { sort: "asc", nulls: "first" } }],
  });
  const candidates = [...new Set([...ordered, ...siblings])];
  if (!candidates.some((p) => !p.retiredAt)) return "unreachable";
  let transient = false;
  for (const person of candidates) {
    const claim = { personId: person.id, orgId: person.orgId };
    try {
      await removeShare(claim, row.shareId as string);
      return "done";
    } catch (error) {
      if (!(error instanceof EngineHttpError)) throw error;
      if (isTransient(error)) transient = true;
    }
  }
  if (transient) return "retry";
  // Nobody was taken. Only a read that could have shown the share and did not
  // proves it is gone: the sharer's own list, or the project as a member sees
  // it. A list that cannot be read proves nothing.
  let proven = false;
  for (const person of candidates) {
    const claim = { personId: person.id, orgId: person.orgId };
    try {
      const mine = await sharesMine(claim);
      if ([...mine.copies, ...mine.live_refs].some((c) => c.id === row.shareId))
        return "standing";
    } catch (error) {
      if (!(error instanceof EngineHttpError)) throw error;
      if (isTransient(error)) return "retry";
    }
    if (person.retiredAt) continue;
    try {
      const detail = await getSubject(claim, row.projectId);
      if (detail.copies.some((c) => c.id === row.shareId)) return "standing";
      proven = true;
    } catch (error) {
      if (!(error instanceof EngineHttpError)) throw error;
      if (isTransient(error)) return "retry";
    }
  }
  return proven ? "gone" : "standing";
}

// No answer, the engine itself failing, a key or clock that is refused for a
// while, or a rate limit: asking again later may help. Any other refusal is the
// engine's answer to this person.
function isTransient(error: EngineHttpError) {
  return (
    error.status === 0 ||
    error.status >= 500 ||
    error.status === 401 ||
    error.status === 408 ||
    error.status === 429
  );
}

// Step 9: delete the bytes of every removed copy, and only then confirm.
export async function sweepRemovedCopies(clock: RunClock) {
  if (clock.expired()) return 0;
  let removed: string[];
  try {
    removed = (await removedCopies()).share_ids;
  } catch (error) {
    if (error instanceof EngineHttpError) return 0;
    throw error;
  }
  let confirmed = 0;
  for (let at = 0; at < removed.length; at += CONFIRM_CHUNK) {
    const ids = removed.slice(at, at + CONFIRM_CHUNK);
    await prisma.projectCopy.deleteMany({ where: { shareId: { in: ids } } });
    // A row that could not take its share back is told that it is gone.
    await prisma.projectItem.updateMany({
      where: {
        shareId: { in: ids },
        hiddenAt: null,
        state: "failed",
        failReason: { in: ["withdraw_failed", "removal_failed"] },
      },
      data: { shareId: null, standingSince: null, failReason: "removed" },
    });
    // What was still being added tells its adder why it did not come to be
    // (nothing is kept of it when the project itself is gone); everything else
    // that had that share goes.
    const pending = await prisma.projectItem.findMany({
      where: {
        shareId: { in: ids },
        hiddenAt: null,
        state: { in: ["waiting", "shared", "stored"] },
      },
    });
    const undecided: string[] = [];
    for (const row of pending) {
      // Out of time or no clear answer: the row stays and a later run decides.
      if (clock.expired() || (await leaveReason(row)) === "unknown")
        undecided.push(row.id);
    }
    await prisma.projectItem.deleteMany({
      where: { shareId: { in: ids }, id: { notIn: undecided } },
    });
    // An id whose row is undecided is not confirmed yet: its bytes may be
    // written again before the row is settled, and the next sweep clears them.
    const held = new Set(
      pending.filter((r) => undecided.includes(r.id)).map((r) => r.shareId),
    );
    const settled = ids.filter((id) => !held.has(id));
    if (settled.length > 0) await confirmRemovedCopies(settled);
    confirmed += settled.length;
  }
  return confirmed;
}
