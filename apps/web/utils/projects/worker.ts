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
} from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { runLane } from "@/utils/engine/outbox";
import { runMailReader } from "@/utils/engine/mail/reader";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
import {
  ContentUnavailableError,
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

// waiting -> shared -> stored -> ready; failed can be tried again.
const NEXT: Record<string, string[]> = {
  waiting: ["shared", "failed"],
  shared: ["stored", "failed"],
  stored: ["ready", "failed"],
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
                failReason: { in: [...GONE_REASONS] },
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

const GONE_REASONS = ["deleted", "too_large", "unlinked"] as const;

async function advance(row: ProjectItem, clock: RunClock, deps: WorkerDeps) {
  const now = clock.now();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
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
    if (!person) {
      await prisma.projectItem.deleteMany({ where: { id: row.id } });
      return false;
    }
    const claim = { personId: person.id, orgId: person.orgId };
    switch (row.state) {
      case "waiting":
        return await stepShare(row, claim, clock, deps);
      case "shared":
        return await stepStore(row, clock, deps);
      case "stored":
        return await stepCheck(row, claim, clock);
    }
    return false;
  } finally {
    await prisma.projectItem.updateMany({
      where: { id: row.id, leaseUntil },
      data: { leaseUntil: null },
    });
  }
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
      await moveTo(row, "shared", { shareId: share.id, tries: 0 });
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
async function stepStore(row: ProjectItem, clock: RunClock, deps: WorkerDeps) {
  const shareId = row.shareId as string;
  let content: Content;
  try {
    content = await (deps.readContent ?? readItemContent)(row);
  } catch (error) {
    if (error instanceof ContentUnavailableError) {
      await moveTo(row, "failed", { failReason: error.reason });
      await dropGoneShare({
        ...row,
        state: "failed",
        failReason: error.reason,
      });
      return false;
    }
    logger.warn("Reading content failed", {
      error: error instanceof Error ? error.name : "error",
    });
    await later(row, clock);
    return false;
  }
  await writeCopy(shareId, content);
  const shown = displayFields(content);
  // The row is gone when the share was removed and confirmed meanwhile.
  const moved = await moveTo(row, "stored", { ...shown, tries: 0 });
  if (moved === 0) {
    await prisma.projectCopy.deleteMany({ where: { shareId } });
    return false;
  }
  if (content.kind === "email") await addAttachmentRows(row, content);
  return true;
}

// d: ask again whether the share still exists; e: only now ready.
async function stepCheck(row: ProjectItem, claim: Claim, clock: RunClock) {
  const shareId = row.shareId as string;
  try {
    const detail = await getSubject(claim, row.projectId);
    if (detail.copies.some((c) => c.id === shareId)) {
      await moveTo(row, "ready", {});
      return true;
    }
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
    if (error.status !== 404) {
      await later(row, clock);
      return false;
    }
  }
  await prisma.projectCopy.deleteMany({ where: { shareId } });
  await prisma.projectItem.deleteMany({ where: { id: row.id } });
  return false;
}

// A share whose content cannot be had is withdrawn; the adder is told why.
async function dropGoneShare(row: ProjectItem) {
  if (!row.shareId) return false;
  const person = await prisma.enginePerson.findFirst({
    where: { id: row.personId, retiredAt: null },
  });
  if (!person) return false;
  try {
    await removeShare(
      { personId: person.id, orgId: person.orgId },
      row.shareId,
    );
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
    if (error.status !== 404) {
      await prisma.projectItem.updateMany({
        where: { id: row.id },
        data: { nextTryAt: new Date(Date.now() + 30_000) },
      });
      return false;
    }
  }
  await prisma.projectItem.updateMany({
    where: { id: row.id },
    data: { shareId: null },
  });
  return true;
}

async function writeCopy(shareId: string, content: Content) {
  await prisma.projectCopy.deleteMany({ where: { shareId } });
  await prisma.projectCopy.create({
    data: {
      shareId,
      kind: content.kind,
      meta: content.meta as Prisma.InputJsonValue,
      html: content.kind === "email" ? content.html : null,
      text: content.kind === "email" ? content.text : null,
    },
  });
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
    for (
      let seq = 0, at = 0;
      at < content.data.length;
      seq++, at += PART_BYTES
    ) {
      await prisma.projectCopyPart.create({
        data: {
          shareId,
          kind: "file",
          name: "",
          seq,
          mime: content.meta.mime,
          data: new Uint8Array(content.data.subarray(at, at + PART_BYTES)),
        },
      });
    }
  }
  await prisma.projectCopy.update({
    where: { shareId },
    data: { complete: true },
  });
}

function displayFields(content: Content) {
  if (content.kind === "email") {
    return {
      title: content.meta.subject,
      threadId: content.threadId,
      sentAt: new Date(content.meta.date),
    };
  }
  return {
    title: content.meta.name,
    mime: content.meta.mime,
    size: BigInt(content.meta.size),
  };
}

// Attachments come along as items of their own, named after the mail.
async function addAttachmentRows(row: ProjectItem, content: Content) {
  if (content.kind !== "email" || content.attachments.length === 0) return;
  await prisma.projectItem.createMany({
    data: content.attachments.map((a, i) => ({
      personId: row.personId,
      projectId: row.projectId,
      connectionId: row.connectionId,
      itemId: `${row.itemId}/file/${i + 1}`,
      source: row.source,
      kind: "file",
      title: a.name,
      mime: a.mime,
      size: BigInt(a.size),
      threadId: content.threadId,
      sentAt: new Date(content.meta.date),
    })),
    skipDuplicates: true,
  });
}

async function projectIsGone(claim: Claim, projectId: string) {
  try {
    await getSubject(claim, projectId);
    return false;
  } catch (error) {
    return error instanceof EngineHttpError && error.status === 404;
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
  if (connection.source === "gmail") {
    const messageId = row.itemId.split("/file/")[0];
    await prisma.engineMailItem.createMany({
      data: [{ connectionId: connection.id, messageId, due: 3 }],
      skipDuplicates: true,
    });
    await prisma.engineMailItem.updateMany({
      where: { connectionId: connection.id, messageId, version: null },
      data: { due: 3 },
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
async function finishRemovals(clock: RunClock) {
  let done = 0;
  const now = clock.now();
  const rows = await prisma.projectItem.findMany({
    where: { hiddenAt: { not: null }, removeAt: { lte: now } },
    take: 100,
  });
  for (const row of rows) {
    if (clock.expired()) return done;
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const { count } = await prisma.projectItem.updateMany({
      where: {
        id: row.id,
        hiddenAt: { not: null },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: { leaseUntil },
    });
    if (count === 0) continue;
    if (!row.shareId || (await withdraw(row))) {
      await prisma.projectItem.deleteMany({
        where: { id: row.id, hiddenAt: { not: null } },
      });
      done++;
    } else {
      await prisma.projectItem.updateMany({
        where: { id: row.id },
        data: { leaseUntil: null, nextTryAt: new Date(now.getTime() + 30_000) },
      });
    }
  }

  const projects = await prisma.projectHidden.findMany({
    where: { removeAt: { lte: now } },
    take: 20,
  });
  for (const hidden of projects) {
    if (clock.expired()) return done;
    const person = await prisma.enginePerson.findFirst({
      where: { id: hidden.personId, retiredAt: null },
    });
    if (person) {
      try {
        await deleteSubject(
          { personId: person.id, orgId: person.orgId },
          hidden.projectId,
        );
      } catch (error) {
        if (!(error instanceof EngineHttpError) || error.status !== 404)
          continue;
      }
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

async function withdraw(row: ProjectItem) {
  const person = await prisma.enginePerson.findFirst({
    where: { id: row.removedBy ?? row.personId, retiredAt: null },
  });
  if (!person) return false;
  try {
    await removeShare(
      { personId: person.id, orgId: person.orgId },
      row.shareId as string,
    );
    return true;
  } catch (error) {
    return error instanceof EngineHttpError && error.status === 404;
  }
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
    await prisma.projectItem.deleteMany({ where: { shareId: { in: ids } } });
    await confirmRemovedCopies(ids);
    confirmed += ids.length;
  }
  return confirmed;
}
