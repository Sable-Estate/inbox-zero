import { randomUUID } from "node:crypto";
import pick from "lodash/pick";
import { Prisma, type EngineOutbox } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { getEngineConfig } from "@/utils/engine/config";
import {
  EngineHttpError,
  ingest,
  personLeft,
  removeConnection,
  removePerson,
} from "@/utils/engine/client";
import {
  ensureEngineConnection,
  type EngineLink,
} from "@/utils/engine/identity";
import {
  refusesContactFields,
  rememberContactFieldsRefused,
} from "@/utils/engine/address-books/support";
import { claimReader } from "@/utils/engine/mail/lease";
import { createRunClock, type RunClock } from "@/utils/engine/run-clock";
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

  const rows = batchRows(link, items, now);
  await prisma.engineOutbox.createMany({ data: rows });
  return { queued: true, batches: rows.length };
}

export function batchRows(link: EngineLink, items: EngineItem[], now: Date) {
  return chunk(items.map(onlyContractFields), BATCH_SIZE).map((batch) => ({
    personId: link.personId,
    connectionId: link.connectionId,
    kind: "batch",
    body: { items: batch },
    batchId: randomUUID(),
    nextTryAt: now,
    createdAt: now,
  }));
}

// An empty batch that only replaces the list of own addresses.
export function ownAddressesRow(
  link: EngineLink,
  addresses: string[],
  now: Date,
) {
  return {
    personId: link.personId,
    connectionId: link.connectionId,
    kind: "batch",
    body: { items: [], own_addresses: addresses },
    batchId: randomUUID(),
    nextTryAt: now,
    createdAt: now,
  };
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
  // A removal is kept until the engine has confirmed it.
  if (isRemoval) return { action: "retry" };
  if (status === 409 && REMOVED_IDENTITY_CODES.has(code))
    return { action: "drop" };
  // 413: the body is too big; it goes in halves like a refused batch.
  if (status === 400 || status === 409 || status === 413)
    return { action: "park", code };
  return { action: "retry" };
}

export function retryDelayMs(tries: number) {
  return Math.min(5000 * 2 ** Math.max(tries - 1, 0), PAUSE_MS);
}

// Sends what is due for one lane (a connection, or a person for a person
// removal), oldest first. Only one run holds a lane at a time; the lease is
// renewed before each row, and a run whose lease was taken over stops.
export async function runLane(
  lane: string,
  clock: RunClock = createRunClock(new Date()),
) {
  const lease = await claimLane(lane, clock.now());
  if (!lease) return { sent: 0, skipped: true };
  let sent = 0;
  try {
    const connection = await prisma.engineConnection.findUnique({
      where: { id: lane },
      select: { holdUntil: true },
    });
    for (let i = 0; i < MAX_ROWS_PER_LANE_RUN; i++) {
      if (clock.expired()) break;
      const head = await prisma.engineOutbox.findFirst({
        where: {
          parkedCode: null,
          OR: [{ connectionId: lane }, { connectionId: null, personId: lane }],
        },
        orderBy: { seq: "asc" },
      });
      if (!head || head.nextTryAt > clock.now()) break;
      // Removals never wait behind a paused list.
      const held =
        head.kind === "batch" &&
        connection?.holdUntil &&
        connection.holdUntil > clock.now();
      if (held) break;
      if (!(await renewLane(lease, clock.now()))) break;
      if (!(await sendRow(head, clock.now()))) break;
      sent++;
    }
  } finally {
    await releaseLane(lease);
  }
  return { sent, skipped: false };
}

// true: carry on with the next row of the lane.
async function sendRow(row: EngineOutbox, now: Date) {
  const error = await attempt(row);
  const answer = classifyAnswer(row.kind, error);

  // Bound to the batch id just sent, so a step is never taken twice.
  const sentRow = { seq: row.seq, batchId: row.batchId };

  switch (answer.action) {
    case "done": {
      // Taken without the fields what the engine refused with them.
      const { withdrawn } = bodyOf(row);
      if (withdrawn && row.connectionId) {
        // The reader holds the mail now: the row waits and is sent again.
        if (!(await engineIsOlder(row, withdrawn, now)))
          return waitForReader(row, now);
      }
      const { part, rest } = nextPart(row);
      if (rest.length === 0) {
        await finishRow(row);
        return true;
      }
      await prisma.engineOutbox.updateMany({
        where: sentRow,
        data: {
          body: { items: rest },
          batchId: randomUUID(),
          partSize: part.length * 2,
          tries: 0,
        },
      });
      return true;
    }
    case "drop":
      await prisma.engineOutbox.deleteMany({ where: { seq: row.seq } });
      return true;
    case "park": {
      // An engine that went back to an older version does not know the
      // contact fields: the batch goes without them, before any halving or
      // parking.
      if (error?.status === 400 && row.kind === "batch") {
        const resent = await resendWithoutContactFields(row, error, now);
        if (resent === "waits") return waitForReader(row, now);
        if (resent) return true;
      }
      const { withdrawn } = bodyOf(row);
      if (withdrawn) {
        // Refused without the fields too: the cause is another one, and the
        // marks go back on.
        const items = (bodyOf(row).items ?? []).map((i) =>
          withdrawn.includes(i.item_id) ? { ...i, bulk: true } : i,
        );
        row.body = { items };
        await prisma.engineOutbox.updateMany({
          where: sentRow,
          data: { body: { items } },
        });
      }
      const { part, rest } = nextPart(row);
      if (part.length === 0) {
        // A refused list of own addresses: the reader keeps its note of the
        // list, so the same list is not sent again; a changed list is.
        logger.error("Engine refused the own addresses", {
          code: answer.code,
          status: error?.status,
        });
        await prisma.engineOutbox.deleteMany({ where: sentRow });
        return true;
      }
      if (part.length > 1) {
        logger.warn("Engine refused a batch; sending it in parts", {
          code: answer.code,
          status: error?.status,
          items: part.length,
        });
        // The row keeps its place in the lane, so nothing overtakes.
        await prisma.engineOutbox.updateMany({
          where: sentRow,
          data: {
            batchId: randomUUID(),
            partSize: Math.ceil(part.length / 2),
            tries: 0,
          },
        });
        return true;
      }
      logger.error("Engine refused an item; parked", {
        code: answer.code,
        status: error?.status,
      });
      // Titles and addresses go at once; ids and versions stay so a later
      // list does not queue the same version again.
      await parkItems({ row, sentRow, part, rest, code: answer.code, now });
      return true;
    }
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
      if (row.kind !== "batch" && error && error.status >= 400) {
        logger.error("Engine refused a removal; trying again later", {
          status: error.status,
          code: error.code,
        });
      }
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

type Body = {
  items?: EngineItem[];
  own_addresses?: string[];
  withdrawn?: string[];
};

function bodyOf(row: EngineOutbox) {
  return (row.body ?? {}) as Body;
}

function markedIdsOf(row: EngineOutbox) {
  return (bodyOf(row).items ?? [])
    .filter((i) => i.bulk !== undefined)
    .map((i) => i.item_id);
}

function withoutBulk(items: EngineItem[]) {
  return items.map(({ bulk: _bulk, ...item }) => item);
}

// The engine refused a batch with the contact fields. The batch goes again
// without them, once, and only when the engine takes it so is it known to be
// an older one: a refusal that persists has another cause, and one that names
// another property is not about the fields at all.
async function resendWithoutContactFields(
  row: EngineOutbox,
  error: EngineHttpError,
  now: Date,
) {
  const body = bodyOf(row);
  const marked = markedIdsOf(row);
  if (
    marked.length > 0 &&
    !body.withdrawn &&
    refusesContactFields(error, { byCode: true })
  ) {
    await prisma.engineOutbox.updateMany({
      where: { seq: row.seq, batchId: row.batchId },
      data: {
        body: { items: withoutBulk(body.items ?? []), withdrawn: marked },
        batchId: randomUUID(),
        tries: 0,
      },
    });
    return true;
  }
  if (
    body.own_addresses &&
    row.connectionId &&
    refusesContactFields(error, { byCode: false })
  ) {
    if (!(await engineIsOlder(row, [], now))) return "waits";
    await prisma.engineOutbox.deleteMany({ where: { seq: row.seq } });
    return true;
  }
  return false;
}

// Asked again after the usual wait, without counting as a failure.
async function waitForReader(row: EngineOutbox, now: Date) {
  await prisma.engineOutbox.updateMany({
    where: { seq: row.seq },
    data: { nextTryAt: new Date(now.getTime() + retryDelayMs(1)) },
  });
  return false;
}

// The mail that went out marked loses its stored mark, so that the round
// sends it again once the engine knows the fields; the connection waits like
// after a refused probe and then starts that round afresh. What still waits
// in the outbox goes without the fields. Only while no reader pass holds the
// mail: false means it did, and nothing was changed.
async function engineIsOlder(
  row: EngineOutbox,
  withdrawn: string[],
  now: Date,
) {
  const connectionId = row.connectionId as string;
  const hasReader = await prisma.engineMailReader.findUnique({
    where: { connectionId },
    select: { connectionId: true },
  });
  const lease = hasReader ? await claimReader(connectionId, now) : null;
  if (hasReader && !lease) return false;
  try {
    await resetForOlderEngine(row, connectionId, withdrawn, now);
  } finally {
    if (lease)
      await prisma.engineMailReader.updateMany({
        where: { connectionId, leaseUntil: lease.until },
        data: { leaseUntil: null },
      });
  }
  return true;
}

async function resetForOlderEngine(
  row: EngineOutbox,
  connectionId: string,
  withdrawn: string[],
  now: Date,
) {
  const waiting = (
    await prisma.engineOutbox.findMany({
      where: { connectionId, parkedCode: null, kind: "batch" },
    })
  ).filter((r) => markedIdsOf(r).length > 0 || bodyOf(r).own_addresses);
  const ids = [...new Set([...withdrawn, ...waiting.flatMap(markedIdsOf)])];
  // Before the rows are changed: a stop in between leaves rows that are
  // refused and stripped again.
  await prisma.$transaction([
    prisma.engineMailItem.updateMany({
      where: { connectionId, messageId: { in: ids } },
      data: { mark: null },
    }),
    prisma.engineMailReader.updateMany({
      where: { connectionId },
      data: {
        bulkSince: null,
        bulkDone: false,
        bulkCursor: null,
        ownAddresses: null,
      },
    }),
  ]);
  for (const r of waiting) {
    const items = withoutBulk(bodyOf(r).items ?? []);
    if (items.length === 0)
      await prisma.engineOutbox.deleteMany({ where: { seq: r.seq } });
    else
      await prisma.engineOutbox.updateMany({
        where: { seq: r.seq },
        data: { body: { items }, batchId: randomUUID(), tries: 0 },
      });
  }
  rememberContactFieldsRefused(row.personId, now.getTime());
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
  if (row.kind === "person_left")
    return await personLeft(person.id, person.orgId);
  if (!row.connectionId) return;
  if (row.kind === "remove_connection") {
    return await removeConnection(subject, row.connectionId);
  }

  const connection = await prisma.engineConnection.findUnique({
    where: { id: row.connectionId },
  });
  // Retired meanwhile: its removal is queued, so this batch is not wanted.
  if (!connection || connection.retiredAt) return;
  const own = (row.body as { own_addresses?: string[] } | null)?.own_addresses;
  await ingest({
    ...(own ? { own_addresses: own } : {}),
    person_id: person.id,
    org_id: person.orgId,
    connection_id: connection.id,
    source: connection.source as EngineSource,
    epoch: connection.epoch,
    batch_id: row.batchId ?? randomUUID(),
    items: nextPart(row).part,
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
  // Who left keeps the retired row: if the user is deleted later, the sweep
  // asks the engine to erase them and what they shared.
  if (row.kind === "person_left") {
    await prisma.engineConnection.deleteMany({
      where: { personId: row.personId, retiredAt: { not: null } },
    });
  }
}

export type Lease = { lane: string; until: Date };

export async function claimLane(
  lane: string,
  now: Date,
): Promise<Lease | null> {
  const until = new Date(now.getTime() + LEASE_MS);
  const where = {
    id: lane,
    OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
  };
  const connection = await prisma.engineConnection.updateMany({
    where,
    data: { leaseUntil: until },
  });
  if (connection.count > 0) return { lane, until };
  const person = await prisma.enginePerson.updateMany({
    where,
    data: { leaseUntil: until },
  });
  return person.count > 0 ? { lane, until } : null;
}

// Extends the lease only while it still holds the value this run set last;
// false means another run took the lane over.
export async function renewLane(lease: Lease, now: Date) {
  const until = new Date(now.getTime() + LEASE_MS);
  const where = { id: lease.lane, leaseUntil: lease.until };
  const data = { leaseUntil: until };
  const renewed =
    (await prisma.engineConnection.updateMany({ where, data })).count +
    (await prisma.enginePerson.updateMany({ where, data })).count;
  if (renewed === 0) return false;
  lease.until = until;
  return true;
}

export async function releaseLane(lease: Lease) {
  const where = { id: lease.lane, leaseUntil: lease.until };
  const data = { leaseUntil: null };
  await prisma.engineConnection.updateMany({ where, data });
  await prisma.enginePerson.updateMany({ where, data });
}

const ITEM_FIELDS = [
  "item_id",
  "kind",
  "version",
  "op",
  "title",
  "people",
  "dates",
  "container",
  "links",
  "size",
  "mime",
  "labels",
  "bulk",
  "url",
  "last_verified_at",
] as const satisfies readonly (keyof EngineItem)[];
const PERSON_FIELDS = ["address", "handle", "name", "role"];
const DATE_FIELDS = [
  "created_at",
  "updated_at",
  "sent_at",
  "start_at",
  "end_at",
];
const CONTAINER_FIELDS = ["thread", "channel", "folder"];
const LINK_FIELDS = [
  "message_id",
  "in_reply_to",
  "references",
  "provider_thread_id",
];

// The engine rejects a whole batch carrying any field it does not know (body
// text included), so only the contract's fields go out.
function onlyContractFields(item: EngineItem): EngineItem {
  const out: Record<string, unknown> = pick(item, ITEM_FIELDS);
  if (Array.isArray(out.people)) {
    out.people = out.people.map((p) => pick(p, PERSON_FIELDS));
  }
  if (out.dates) out.dates = pick(out.dates, DATE_FIELDS);
  if (out.container) out.container = pick(out.container, CONTAINER_FIELDS);
  if (out.links) out.links = pick(out.links, LINK_FIELDS);
  return out as EngineItem;
}

// A refused batch is sent in parts from its front: half as many items after a
// refusal, twice as many after a success.
function nextPart(row: EngineOutbox) {
  const body = row.body as { items?: EngineItem[] } | null;
  const items = body?.items ?? [];
  const size = row.partSize ?? items.length;
  return { part: items.slice(0, size), rest: items.slice(size) };
}

function chunk<T>(list: T[], size: number) {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// One parked row per connection and item: a new refusal replaces the old row
// and adds to its tries, which the daily list reads to wait longer each time.
async function parkItems({
  row,
  sentRow,
  part,
  rest,
  code,
  now,
}: {
  row: EngineOutbox;
  sentRow: { seq: number; batchId: string | null };
  part: EngineItem[];
  rest: EngineItem[];
  code: string;
  now: Date;
}) {
  const ids = new Set(part.map((i) => i.item_id));
  const earlier = await prisma.engineOutbox.findMany({
    where: { connectionId: row.connectionId, parkedCode: { not: null } },
    select: {
      seq: true,
      parkedItems: true,
      tries: true,
      parkedCode: true,
      createdAt: true,
    },
  });
  const replaced: number[] = [];
  const tries = new Map<string, number>();
  const kept: {
    personId: string;
    connectionId: string | null;
    kind: string;
    batchId: string;
    parkedCode: string | null;
    parkedItems: [string, number][];
    tries: number;
    createdAt: string;
  }[] = [];
  for (const old of earlier) {
    const items = (old.parkedItems ?? []) as [string, number][];
    if (!items.some(([id]) => ids.has(id))) continue;
    replaced.push(old.seq);
    for (const [id, version] of items) {
      if (ids.has(id)) tries.set(id, Math.max(old.tries, tries.get(id) ?? 0));
      else
        kept.push({
          personId: row.personId,
          connectionId: row.connectionId,
          kind: row.kind,
          batchId: randomUUID(),
          parkedCode: old.parkedCode,
          parkedItems: [[id, version]],
          tries: old.tries,
          createdAt: old.createdAt.toISOString(),
        });
    }
  }
  const parked = part.map((item) => ({
    personId: row.personId,
    connectionId: row.connectionId,
    kind: row.kind,
    batchId: randomUUID(),
    parkedCode: code,
    parkedItems: [[item.item_id, item.version]],
    tries: (tries.get(item.item_id) ?? 0) + 1,
  }));
  const rows = JSON.stringify([...kept, ...parked]);
  const at = now.toISOString();
  // One statement, so a stop leaves the refused batch whole or parked. The
  // sent row's guarded change goes first: when it matched nothing (the row
  // changed meanwhile), nothing is replaced or added.
  const change =
    rest.length === 0
      ? Prisma.sql`DELETE FROM "EngineOutbox"
          WHERE seq = ${sentRow.seq} AND "batchId" = ${sentRow.batchId}
          RETURNING 1`
      : Prisma.sql`UPDATE "EngineOutbox"
          SET body = ${JSON.stringify({ items: rest })}::jsonb,
            "batchId" = ${randomUUID()}, tries = 0
          WHERE seq = ${sentRow.seq} AND "batchId" = ${sentRow.batchId}
          RETURNING 1`;
  await prisma.$executeRaw`
    WITH sent AS (${change}),
      replaced AS (
        DELETE FROM "EngineOutbox"
        WHERE seq = ANY(${replaced}::int[]) AND EXISTS (SELECT 1 FROM sent)),
      added AS (${insertParked(rows, at)})
    SELECT 1`;
}

function insertParked(rows: string, at: string) {
  return Prisma.sql`
    INSERT INTO "EngineOutbox"
      ("personId", "connectionId", kind, "batchId", "parkedCode", "parkedItems", tries, "createdAt")
    SELECT x."personId", x."connectionId", x.kind, x."batchId", x."parkedCode", x."parkedItems", x.tries, coalesce(x."createdAt", ${at}::timestamp)
    FROM jsonb_to_recordset(${rows}::jsonb) AS x(
      "personId" text, "connectionId" text, kind text, "batchId" text,
      "parkedCode" text, "parkedItems" jsonb, tries int, "createdAt" timestamp)
    WHERE EXISTS (SELECT 1 FROM sent)`;
}
