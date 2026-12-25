import { randomUUID } from "node:crypto";
import type { EngineOutbox } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { getEngineConfig } from "@/utils/engine/config";
import {
  EngineHttpError,
  ingest,
  removeConnection,
  removePerson,
} from "@/utils/engine/client";
import { ensureEngineConnection } from "@/utils/engine/identity";
import type { EngineItem, EngineSource } from "@/utils/engine/types";

const logger = createScopedLogger("engine-outbox");

const BATCH_SIZE = 100;
const LEASE_MS = 5 * 60 * 1000;
const PAUSE_MS = 60 * 60 * 1000;
const MAX_ROWS_PER_LANE_RUN = 50;
const REMOVED_IDENTITY_CODES = new Set([
  "retired_epoch",
  "connection_removed",
  "person_removed",
]);

export type EnqueueResult =
  | { queued: false; reason: "engine off" | "no such link" }
  | { queued: true; batches: number };

// Saves the items first; the cron run sends them. Nothing is stored when the
// engine is off.
export async function enqueueEngineItems({
  source,
  sourceRowId,
  items,
  now = new Date(),
}: {
  source: EngineSource;
  sourceRowId: string;
  items: EngineItem[];
  now?: Date;
}): Promise<EnqueueResult> {
  if (!getEngineConfig()) return { queued: false, reason: "engine off" };
  const link = await ensureEngineConnection({ source, sourceRowId, now });
  if (!link) return { queued: false, reason: "no such link" };
  if (items.length === 0) return { queued: true, batches: 0 };

  const rows = chunk(items.map(withoutBodies), BATCH_SIZE).map((batch) => ({
    personId: link.personId,
    connectionId: link.connectionId,
    kind: "batch",
    body: { items: batch },
    batchId: randomUUID(),
    nextTryAt: now,
  }));
  await prisma.engineOutbox.createMany({ data: rows });
  return { queued: true, batches: rows.length };
}

export type AnswerAction =
  | { action: "done" }
  | { action: "drop" }
  | { action: "park"; code: string }
  | { action: "pause" }
  | { action: "retry" };

// What the engine's answer means for the row at the head of a lane.
export function classifyAnswer(
  kind: string,
  error: EngineHttpError | null,
): AnswerAction {
  if (!error) return { action: "done" };
  const isRemoval = kind !== "batch";
  const { status, code } = error;
  // The engine only knows a person once something was sent for them.
  if (isRemoval && status === 403 && code === "person_forbidden") {
    return { action: "done" };
  }
  if (status === 401 || status === 403) return { action: "pause" };
  if (isRemoval && (status === 404 || status === 409))
    return { action: "done" };
  if (status === 409 && REMOVED_IDENTITY_CODES.has(code))
    return { action: "drop" };
  if (status === 400 || status === 409) return { action: "park", code };
  return { action: "retry" };
}

export function retryDelayMs(tries: number) {
  return Math.min(5000 * 2 ** Math.max(tries - 1, 0), PAUSE_MS);
}

// Sends what is due for one lane (a connection, or a person for a person
// removal), oldest first. Only one run holds a lane at a time.
export async function runLane(lane: string, now = new Date()) {
  if (!(await claimLane(lane, now))) return { sent: 0, skipped: true };
  let sent = 0;
  try {
    for (let i = 0; i < MAX_ROWS_PER_LANE_RUN; i++) {
      const head = await prisma.engineOutbox.findFirst({
        where: {
          parkedCode: null,
          OR: [{ connectionId: lane }, { connectionId: null, personId: lane }],
        },
        orderBy: { seq: "asc" },
      });
      if (!head || head.nextTryAt > now) break;
      if (!(await sendRow(head, now))) break;
      sent++;
    }
  } finally {
    await releaseLane(lane);
  }
  return { sent, skipped: false };
}

// true: carry on with the next row of the lane.
async function sendRow(row: EngineOutbox, now: Date) {
  const error = await attempt(row);
  const answer = classifyAnswer(row.kind, error);

  switch (answer.action) {
    case "done":
      await finishRow(row);
      return true;
    case "drop":
      await prisma.engineOutbox.deleteMany({ where: { seq: row.seq } });
      return true;
    case "park":
      logger.error("Engine refused a batch; parked", {
        code: answer.code,
        status: error?.status,
        kind: row.kind,
      });
      await prisma.engineOutbox.updateMany({
        where: { seq: row.seq },
        data: { parkedCode: answer.code },
      });
      return true;
    case "pause":
      logger.error("Engine refused our credentials; waiting an hour", {
        status: error?.status,
        code: error?.code,
      });
      await prisma.engineOutbox.updateMany({
        where: { seq: row.seq },
        data: { nextTryAt: new Date(now.getTime() + PAUSE_MS) },
      });
      return false;
    case "retry": {
      const tries = row.tries + 1;
      await prisma.engineOutbox.updateMany({
        where: { seq: row.seq },
        data: {
          tries,
          nextTryAt: new Date(now.getTime() + retryDelayMs(tries)),
        },
      });
      return false;
    }
  }
}

async function attempt(row: EngineOutbox): Promise<EngineHttpError | null> {
  try {
    await call(row);
    return null;
  } catch (error) {
    if (error instanceof EngineHttpError) return error;
    throw error;
  }
}

async function call(row: EngineOutbox) {
  const person = await prisma.enginePerson.findUnique({
    where: { id: row.personId },
  });
  if (!person) return; // identity already confirmed gone
  const subject = { personId: person.id, orgId: person.orgId };

  if (row.kind === "remove_person") return await removePerson(subject);
  if (!row.connectionId) return;
  if (row.kind === "remove_connection") {
    return await removeConnection(subject, row.connectionId);
  }

  const connection = await prisma.engineConnection.findUnique({
    where: { id: row.connectionId },
  });
  // Retired meanwhile: its removal is queued, so this batch is not wanted.
  if (!connection || connection.retiredAt) return;
  const body = row.body as { items: EngineItem[] } | null;
  await ingest({
    person_id: person.id,
    org_id: person.orgId,
    connection_id: connection.id,
    source: connection.source as EngineSource,
    epoch: connection.epoch,
    batch_id: row.batchId ?? randomUUID(),
    items: body?.items ?? [],
  });
}

// A confirmed removal also lets go of the identity rows it was kept for.
async function finishRow(row: EngineOutbox) {
  await prisma.engineOutbox.deleteMany({ where: { seq: row.seq } });
  if (row.kind === "remove_connection" && row.connectionId) {
    await prisma.engineConnection.deleteMany({
      where: { id: row.connectionId, retiredAt: { not: null } },
    });
  }
  if (row.kind === "remove_person") {
    await prisma.$transaction([
      prisma.engineConnection.deleteMany({
        where: { personId: row.personId, retiredAt: { not: null } },
      }),
      prisma.enginePerson.deleteMany({
        where: { id: row.personId, retiredAt: { not: null } },
      }),
    ]);
  }
}

export async function claimLane(lane: string, now: Date) {
  const until = new Date(now.getTime() + LEASE_MS);
  const where = {
    id: lane,
    OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
  };
  const connection = await prisma.engineConnection.updateMany({
    where,
    data: { leaseUntil: until },
  });
  if (connection.count > 0) return true;
  const person = await prisma.enginePerson.updateMany({
    where,
    data: { leaseUntil: until },
  });
  return person.count > 0;
}

export async function releaseLane(lane: string) {
  await prisma.engineConnection.updateMany({
    where: { id: lane },
    data: { leaseUntil: null },
  });
  await prisma.enginePerson.updateMany({
    where: { id: lane },
    data: { leaseUntil: null },
  });
}

// The engine rejects a whole batch carrying any body text.
function withoutBodies(item: EngineItem): EngineItem {
  const { snippet, body, message_body, ...rest } = item as EngineItem &
    Record<string, unknown>;
  return rest as EngineItem;
}

function chunk<T>(list: T[], size: number) {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
