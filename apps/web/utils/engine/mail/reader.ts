import type { Prisma } from "@/generated/prisma/client";
import type { EngineMailItem } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";
import {
  addressBookSupport,
  contactFieldsRefusedRecently,
  ownAddressesRefusedBefore,
  rememberOwnAddressesRefused,
  rememberContactFieldsRefused,
  refusesContactFields,
} from "@/utils/engine/address-books/support";
import { EngineHttpError, ingest } from "@/utils/engine/client";
import { randomUUID } from "node:crypto";
import { createScopedLogger } from "@/utils/logger";
import { LocalMailSyncPausedError } from "@/utils/email/local-mail-sync-budget";
import {
  ensureEngineConnection,
  type EngineLink,
} from "@/utils/engine/identity";
import {
  batchRows,
  claimLane,
  ownAddressesRow,
  releaseLane,
} from "@/utils/engine/outbox";
import { messagesWantedByProjects } from "@/utils/projects/wanted";
import type { RunClock } from "@/utils/engine/run-clock";
import type { MailEngineSource } from "@/utils/engine/types";
import { openAdapter } from "@/utils/engine/mail/adapters";
import { deleteItems } from "@/utils/engine/mail/gmail-map";
import {
  BEFORE_MARGIN_MS,
  DUE,
  GIVE_UP_TRIES,
  MessageError,
  MINUTE_MS,
  RETRY_WAITS_MS,
  type Commit,
  type MailAdapter,
  type MailRead,
  type PassTools,
  type Priority,
  type ReaderState,
} from "@/utils/engine/mail/pass-types";
import {
  claimReader,
  failureWaitMs,
  isLeaseGuardFailure,
  LEASE_MS,
  leaseGuard,
  LeaseLost,
  nextVersion,
  type Lease,
} from "@/utils/engine/mail/lease";
import { MESSAGES_PER_RESERVATION } from "@/utils/engine/mail/gmail-read";

const logger = createScopedLogger("engine-mail");

const QUIET_MS = 2 * MINUTE_MS;
// The send-as look-up is made at most this often for a mailbox that has one
// sent; a failed look-up is tried again at the next run.
const OWN_ADDRESSES_EVERY_MS = 60 * MINUTE_MS;
const ownAddressesChecked = new Map<string, number>();
const WAITING_BATCHES_LIMIT = 20;

type Outcome = "idle" | "more" | "waiting";

export function startingBounds(start: Date) {
  const after = new Date(start);
  after.setUTCMonth(after.getUTCMonth() - 12);
  return { after, before: new Date(start.getTime() + BEFORE_MARGIN_MS) };
}

// One pass over one mailbox: changes, reads, catch-up pages. Every step saves
// its cursor and its rows together while the lease holds, so a stop at any
// point loses nothing.
export async function runMailReader(connectionId: string, clock: RunClock) {
  const connection = await prisma.engineConnection.findFirst({
    where: {
      id: connectionId,
      source: { in: ["gmail", "microsoft_mail", "imap_mail"] },
      retiredAt: null,
      signedOut: false,
    },
  });
  if (!connection) return { ran: false };
  const link = await ensureEngineConnection({
    source: connection.source as MailEngineSource,
    sourceRowId: connection.sourceRowId,
    now: clock.now(),
  });
  if (link?.connectionId !== connectionId) return { ran: false };

  const bounds = startingBounds(clock.now());
  await prisma.engineMailReader.createMany({
    data: [{ connectionId, ...bounds, nextReadAt: clock.now() }],
    skipDuplicates: true,
  });
  const lease = await claimReader(connectionId, clock.now());
  if (!lease) return { ran: false };
  const reader = await prisma.engineMailReader.findUniqueOrThrow({
    where: { connectionId },
  });

  let next: Prisma.EngineMailReaderUpdateManyMutationInput;
  try {
    // Only while the engine has the address-book routes. A sure answer is
    // kept; when there is none (the engine did not answer), the last sure
    // answer holds, so that the marks of sent mail do not change.
    const support = await addressBookSupport({
      personId: link.personId,
      orgId: link.orgId,
    }).catch(() => ({ supported: false, definitive: false }));
    const bcc = support.definitive ? support.supported : reader.bccOn;
    if (support.definitive && support.supported !== reader.bccOn) {
      // A sure "no" also starts the list of sent mail over, for the next "yes".
      await prisma.engineMailReader.updateMany({
        where: { connectionId, leaseUntil: lease.until },
        data: {
          bccOn: support.supported,
          ...(support.supported
            ? {}
            : {
                bccDone: false,
                bccCursor: null,
                bulkDone: false,
                bulkCursor: null,
                bulkSince: null,
                ownAddresses: null,
              }),
        },
      });
      reader.bccOn = support.supported;
      if (!support.supported) {
        Object.assign(reader, {
          bccDone: false,
          bccCursor: null,
          bulkDone: false,
          bulkCursor: null,
          bulkSince: null,
          ownAddresses: null,
        });
      }
    }
    const outcome = await new Pass({
      connectionId,
      emailAccountId: connection.sourceRowId,
      source: link.source as MailEngineSource,
      link,
      lease,
      clock,
      state: reader,
      bcc,
    }).run();
    const wait = outcome === "more" ? 0 : QUIET_MS;
    next = { tries: 0, nextReadAt: new Date(clock.now().getTime() + wait) };
  } catch (error) {
    if (error instanceof LeaseLost) return { ran: true };
    if (error instanceof LocalMailSyncPausedError) {
      next = {
        nextReadAt: new Date(clock.now().getTime() + error.retryAfterMs),
      };
    } else {
      const tries = reader.tries + 1;
      logger.error("Mail reader failed", {
        connectionId,
        error: error instanceof Error ? error.name : "error",
        tries,
      });
      next = {
        tries,
        nextReadAt: new Date(clock.now().getTime() + failureWaitMs(tries)),
      };
    }
  }
  await prisma.engineMailReader.updateMany({
    where: { connectionId, leaseUntil: lease.until },
    data: { ...next, leaseUntil: null },
  });
  return { ran: true };
}

type PassContext = {
  connectionId: string;
  emailAccountId: string;
  source: MailEngineSource;
  link: EngineLink;
  lease: Lease;
  clock: RunClock;
  state: ReaderState;
  bcc: boolean;
};

type Row = Pick<
  EngineMailItem,
  "messageId" | "version" | "mark" | "files" | "due" | "tries" | "nextTryAt"
>;

class Pass implements PassTools {
  private readonly c: PassContext;
  // A 5xx counts against one message only if another message was read after
  // it in this run; until then it is held (not tried again in this run, not
  // written) and, if no read follows, it is the mailbox's failure.
  private readonly held = new Map<string, { row: Row; error: unknown }>();
  constructor(context: PassContext) {
    this.c = context;
  }

  get connectionId() {
    return this.c.connectionId;
  }
  get emailAccountId() {
    return this.c.emailAccountId;
  }
  get clock() {
    return this.c.clock;
  }
  get state() {
    return this.c.state;
  }
  get bcc() {
    return this.c.bcc;
  }
  // Set once the engine took a batch with the contact fields; an engine that
  // answers 400 to it does not know them.
  get bulk() {
    return this.c.bcc && this.c.state.bulkSince !== null;
  }

  async run(): Promise<Outcome> {
    const { clock } = this.c;
    const adapter = await openAdapter(this.c.source, this);
    const waits = () => adapter.waitsForOutbox && this.outboxFull();
    let bulkStalled = false;
    if (this.c.bcc) await this.syncOwnAddresses(adapter);
    if (!(await waits())) await adapter.changes();
    for (;;) {
      if (clock.expired()) return "more";
      await this.keepLease();
      const changed = await this.take(DUE.changed);
      if (changed.length > 0) {
        if (await this.outboxFull()) return "waiting";
        await this.readRows(adapter, changed, "current");
        continue;
      }
      const catchup = await this.take(DUE.catchup);
      if (catchup.length > 0) {
        if (await this.outboxFull()) return "waiting";
        await this.readRows(adapter, catchup, "backfill");
        continue;
      }
      if (!this.c.state.catchupDone) {
        if (await waits()) return "waiting";
        await adapter.catchUpPage();
        continue;
      }
      const again = await this.take(DUE.again);
      if (again.length > 0) {
        if (await this.outboxFull()) return "waiting";
        await this.readRows(adapter, again, "backfill");
        continue;
      }
      if (await waits()) return "waiting";
      if (this.c.bcc && !this.c.state.bccDone && adapter.sentPage) {
        await adapter.sentPage();
        continue;
      }
      if (
        this.bulk &&
        !this.c.state.bulkDone &&
        adapter.bulkPage &&
        !bulkStalled
      ) {
        bulkStalled = (await adapter.bulkPage()) === false;
        continue;
      }
      if (await adapter.more?.()) continue;
      const outage = this.held.values().next().value;
      if (outage) throw outage.error;
      return "idle";
    }
  }

  // Queued at the start and when the list changes. When the look-up fails, the
  // list that stands is kept and the next run tries again. The first list goes
  // straight to the engine: that also tells whether it knows the contact fields.
  private async syncOwnAddresses(adapter: MailAdapter<unknown>) {
    const { c } = this;
    const probing = c.state.bulkSince === null;
    const now = c.clock.now().getTime();
    const sent = c.state.ownAddresses;
    if (probing) {
      if (contactFieldsRefusedRecently(c.link.personId, now)) return;
    } else if (sent !== null) {
      // Only the mailbox's own address is known for this provider.
      if (!adapter.ownAddresses) return;
      const checked = ownAddressesChecked.get(c.connectionId);
      if (checked !== undefined && now - checked < OWN_ADDRESSES_EVERY_MS)
        return;
    }
    const account = await prisma.emailAccount.findUnique({
      where: { id: c.emailAccountId },
      select: { email: true },
    });
    if (!account) return;
    const others = (await adapter.ownAddresses?.()) ?? null;
    if (others !== null) ownAddressesChecked.set(c.connectionId, now);
    // Gmail's look-up failed: its address alone is never sent as the list.
    if (others === null && adapter.ownAddresses) return;
    const list = [
      ...new Set(
        [account.email, ...(others ?? [])]
          .map((a) => a.trim().toLowerCase())
          .filter(Boolean),
      ),
    ].sort();
    if (JSON.stringify(list) === sent) return;
    if (probing) {
      if (ownAddressesRefusedBefore(c.connectionId, JSON.stringify(list)))
        return;
      return await this.probeContactFields(list);
    }
    await this.commit({ ownAddresses: list });
    c.state.ownAddresses = JSON.stringify(list);
  }

  // The probe holds the outbox lane while it removes the waiting lists and
  // sends its own, so that no older list is sent after it. When another run
  // holds the lane, the probe is asked again at the next run.
  private async probeContactFields(list: string[]) {
    const { c } = this;
    const lane = await claimLane(c.connectionId, c.clock.now());
    if (!lane) return;
    try {
      if (!(await this.sendProbe(list))) return;
    } finally {
      await releaseLane(lane);
    }
    await this.startBulkRound(list);
  }

  // false: the engine did not take the list.
  private async sendProbe(list: string[]) {
    const { c } = this;
    // A list still waiting in the outbox is older than this one and would
    // replace it once sent.
    const waiting = await prisma.engineOutbox.findMany({
      where: { connectionId: c.connectionId, parkedCode: null, kind: "batch" },
      select: { seq: true, body: true },
    });
    const older = waiting
      .filter(
        (r) => (r.body as { own_addresses?: unknown } | null)?.own_addresses,
      )
      .map((r) => r.seq);
    if (older.length > 0)
      await prisma.engineOutbox.deleteMany({ where: { seq: { in: older } } });
    try {
      await ingest({
        person_id: c.link.personId,
        org_id: c.link.orgId,
        connection_id: c.connectionId,
        source: c.link.source,
        epoch: c.link.epoch,
        batch_id: randomUUID(),
        items: [],
        own_addresses: list,
      });
    } catch (error) {
      // Only a plain refusal is an engine without the fields; no answer, a
      // 5xx or a pause is not known yet and is asked again at the next run.
      if (error instanceof EngineHttpError && error.status === 400) {
        if (refusesContactFields(error, { byCode: false }))
          rememberContactFieldsRefused(
            c.link.personId,
            c.clock.now().getTime(),
          );
        else {
          rememberOwnAddressesRefused(c.connectionId, JSON.stringify(list));
          logger.error("Engine refused the own addresses", {
            connectionId: c.connectionId,
            code: error.code,
          });
        }
      }
      return false;
    }
    return true;
  }

  private async startBulkRound(list: string[]) {
    const { c } = this;
    const bulkSince = c.clock.now();
    await this.keepLease();
    await prisma.engineMailReader.updateMany({
      where: { connectionId: c.connectionId },
      data: {
        bulkSince,
        bulkDone: false,
        bulkCursor: null,
        ownAddresses: JSON.stringify(list),
      },
    });
    Object.assign(c.state, {
      bulkDone: false,
      bulkCursor: null,
      bulkSince,
      ownAddresses: JSON.stringify(list),
    });
  }

  private async readRows(
    adapter: MailAdapter<unknown>,
    rows: EngineMailItem[],
    priority: Priority,
  ) {
    const reads = await adapter.read(rows, priority);
    const byId = new Map(rows.map((r) => [r.messageId, r]));
    const lastRead = reads.findLastIndex((r) => !r.failed);
    if (lastRead >= 0) await this.chargeHeld();
    const decided: MailRead<unknown>[] = [];
    reads.forEach((read, i) => {
      if (read.failed && isHoldable(read.failed) && i > lastRead)
        this.held.set(read.id, {
          row: byId.get(read.id) as Row,
          error: read.failed.error,
        });
      else decided.push(read);
    });
    await this.commit(
      await this.decide(
        adapter,
        decided,
        (id) => byId.get(id) as Row,
        this.versionNow(),
      ),
    );
  }

  // A read worked: the held failures were the messages' own after all.
  private async chargeHeld() {
    if (this.held.size === 0) return;
    const failed = [...this.held.values()].map(({ row }) => this.failure(row));
    this.held.clear();
    await this.commit({ failed });
  }

  async applyMessages<M>(
    adapter: MailAdapter<M>,
    all: { id: string; message: M; modifiedAt?: number }[],
    save: Commit,
  ) {
    const known = await prisma.engineMailItem.findMany({
      where: {
        connectionId: this.c.connectionId,
        messageId: { in: all.map((m) => m.id) },
      },
    });
    const byId = new Map<string, Row>(known.map((r) => [r.messageId, r]));
    // A message that failed is tried again by its own timetable; only a
    // change after it was given up starts it afresh.
    const messages = all.filter((m) => {
      const row = byId.get(m.id);
      if (!row || row.tries === 0) return true;
      const changedSince =
        row.tries >= GIVE_UP_TRIES &&
        row.due === DUE.none &&
        row.nextTryAt !== null &&
        m.modifiedAt !== undefined &&
        m.modifiedAt > row.nextTryAt.getTime();
      if (changedSince) byId.set(m.id, { ...row, tries: 0 });
      return changedSince;
    });
    const missing = messages.filter((m) => !byId.has(m.id)).map((m) => m.id);
    const reads: MailRead<M>[] = messages.map((m) => ({
      id: m.id,
      gone: false,
      message: m.message,
    }));
    if (messages.length > 0) await this.chargeHeld();
    const decided = await this.decide(
      adapter,
      reads,
      (id) =>
        byId.get(id) ?? {
          messageId: id,
          version: null,
          mark: null,
          files: 0,
          due: DUE.none,
          tries: 0,
          nextTryAt: null,
        },
      this.versionNow(),
    );
    await this.commit({
      ...save,
      ...decided,
      ensure: missing,
    });
  }

  // What each read means for its row, as one change to save.
  private async decide<M>(
    adapter: MailAdapter<M>,
    reads: MailRead<M>[],
    rowOf: (id: string) => Row,
    readAt: number,
  ) {
    const wanted = await messagesWantedByProjects(
      this.c.connectionId,
      reads.map((r) => r.id),
    );
    const out: Required<
      Pick<Commit, "sent" | "unchanged" | "removed" | "items" | "failed">
    > &
      Commit = {
      sent: [],
      unchanged: [],
      removed: [],
      items: [],
      failed: [],
    };
    for (const read of reads) {
      const row = rowOf(read.id);
      const version = nextVersion(row, readAt);
      if (read.failed) {
        out.failed.push(this.failure(row));
        continue;
      }
      if (read.gone) {
        this.remove(out, row, version);
        continue;
      }
      let keptOut: boolean;
      try {
        keptOut = await adapter.keptOut(read.message);
      } catch (error) {
        // The budget, the network and the mailbox stop the pass; only the
        // message's own faults mark its row.
        if (!(error instanceof MessageError)) throw error;
        out.failed.push(this.failure(row));
        continue;
      }
      try {
        if (keptOut) {
          this.remove(out, row, version);
          continue;
        }
        const mark = adapter.mark(read.message, row.mark);
        const sentAt = adapter.sentAt(read.message);
        if (row.version !== null && row.mark === mark) {
          if (row.due !== DUE.none)
            out.unchanged.push({ id: read.id, mark, due: row.due });
        } else if (
          row.version === null &&
          sentAt < this.c.state.after.getTime() &&
          !wanted.has(read.id)
        ) {
          out.removed.push(read.id);
        } else {
          const mapped = adapter.map(read.message, version, row.mark);
          out.items.push(...mapped.items);
          out.sent.push({
            id: read.id,
            version,
            mark: mapped.mark,
            files: mapped.files,
          });
        }
      } catch {
        out.failed.push(this.failure(row));
      }
    }
    return out;
  }

  private remove(
    out: Required<Pick<Commit, "removed" | "items">>,
    row: Row,
    version: number,
  ) {
    out.removed.push(row.messageId);
    if (row.version !== null) {
      out.items.push(...deleteItems(row.messageId, row.files, version));
    }
  }

  // The message that cannot be read is tried again after 2, 10, 30, 120
  // minutes; after the fifth try it is left alone until it changes.
  private failure(row: Row) {
    const tries = row.tries + 1;
    if (tries >= GIVE_UP_TRIES) {
      logger.error("Mail message could not be read; given up", {
        connectionId: this.c.connectionId,
        messageId: row.messageId,
      });
      return {
        id: row.messageId,
        tries,
        nextTryAt: this.c.clock.now(),
        due: DUE.none,
      };
    }
    return {
      id: row.messageId,
      tries,
      nextTryAt: new Date(
        this.c.clock.now().getTime() + (RETRY_WAITS_MS[tries - 1] as number),
      ),
      // Read in a list, it has no due yet: the retry reads it alone.
      due: row.due === DUE.none ? DUE.again : null,
    };
  }

  // One transaction, only while this run still holds the lease.
  async commit(change: Commit) {
    const { c } = this;
    const where = { connectionId: c.connectionId };
    const now = c.clock.now();
    const statements: Prisma.PrismaPromise<unknown>[] = [
      leaseGuard(c.lease),
      prisma.engineMailReader.updateMany({
        where,
        data: {
          ...change.reader,
          ...(change.ownAddresses
            ? { ownAddresses: JSON.stringify(change.ownAddresses) }
            : {}),
        },
      }),
    ];
    if (change.ownAddresses) {
      statements.push(
        prisma.engineOutbox.createMany({
          data: [ownAddressesRow(c.link, change.ownAddresses, now)],
        }),
      );
    }
    if (change.ensure?.length) {
      statements.push(
        prisma.engineMailItem.createMany({
          data: change.ensure.map((messageId) => ({ ...where, messageId })),
          skipDuplicates: true,
        }),
      );
    }
    for (const due of change.due ?? []) {
      if (due.ids.length === 0) continue;
      if (due.idleOnly) {
        statements.push(
          prisma.engineMailItem.updateMany({
            where: {
              ...where,
              messageId: { in: due.ids },
              version: {
                not: null,
                ...(c.state.bulkSince
                  ? { lt: BigInt(c.state.bulkSince.getTime()) }
                  : {}),
              },
              due: DUE.none,
              tries: { lt: GIVE_UP_TRIES },
            },
            data: { due: due.due },
          }),
        );
        continue;
      }
      statements.push(
        prisma.engineMailItem.createMany({
          data: due.ids.map((messageId) => ({
            ...where,
            messageId,
            due: due.due,
          })),
          skipDuplicates: true,
        }),
      );
      if (due.force) {
        statements.push(
          prisma.engineMailItem.updateMany({
            where: { ...where, messageId: { in: due.ids } },
            data: { due: due.due, tries: 0, nextTryAt: null },
          }),
        );
      }
    }
    for (const s of change.sent ?? []) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, messageId: s.id },
          data: {
            version: s.version,
            mark: s.mark,
            files: s.files,
            due: DUE.none,
            tries: 0,
            nextTryAt: null,
          },
        }),
      );
    }
    // A repair request that came while the message was read keeps its due.
    for (const u of change.unchanged ?? []) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, messageId: u.id, mark: u.mark, due: u.due },
          data: { due: DUE.none, tries: 0, nextTryAt: null },
        }),
      );
    }
    for (const f of change.failed ?? []) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, messageId: f.id },
          data: {
            tries: f.tries,
            nextTryAt: f.nextTryAt,
            ...(f.due === null ? {} : { due: f.due }),
          },
        }),
      );
    }
    if (change.removed?.length) {
      statements.push(
        prisma.engineMailItem.deleteMany({
          where: { ...where, messageId: { in: change.removed } },
        }),
      );
    }
    if (change.seen?.ids.length) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, messageId: { in: change.seen.ids } },
          data: { checkSeen: change.seen.number },
        }),
      );
    }
    if (change.checkEnded !== undefined) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: {
            ...where,
            version: { lt: BigInt(change.checkEnded.startedAt) },
            due: DUE.none,
            tries: { lt: GIVE_UP_TRIES },
            OR: [
              { checkSeen: null },
              { checkSeen: { not: change.checkEnded.number } },
            ],
          },
          data: { due: DUE.again },
        }),
      );
    }
    if (change.allSentAgain) {
      statements.push(
        prisma.engineMailItem.updateMany({
          where: { ...where, version: { not: null }, due: DUE.none },
          data: { due: DUE.again },
        }),
      );
    }
    if (change.items?.length) {
      statements.push(
        prisma.engineOutbox.createMany({
          data: batchRows(c.link, change.items, now),
        }),
      );
    }
    try {
      await prisma.$transaction(statements);
    } catch (error) {
      if (isLeaseGuardFailure(error)) throw new LeaseLost();
      throw error;
    }
  }

  private take(due: number) {
    return prisma.engineMailItem.findMany({
      where: {
        connectionId: this.c.connectionId,
        due,
        messageId: { notIn: [...this.held.keys()] },
        OR: [{ nextTryAt: null }, { nextTryAt: { lte: this.c.clock.now() } }],
      },
      orderBy: { seq: "asc" },
      take: MESSAGES_PER_RESERVATION,
    });
  }

  async outboxFull() {
    const waiting = await prisma.engineOutbox.count({
      where: {
        connectionId: this.c.connectionId,
        kind: "batch",
        parkedCode: null,
      },
    });
    return waiting >= WAITING_BATCHES_LIMIT;
  }

  versionNow() {
    return this.c.clock.now().getTime();
  }

  async keepLease() {
    const { lease, clock } = this.c;
    const until = new Date(clock.now().getTime() + LEASE_MS);
    const { count } = await prisma.engineMailReader.updateMany({
      where: { connectionId: lease.connectionId, leaseUntil: lease.until },
      data: { leaseUntil: until },
    });
    if (count === 0) throw new LeaseLost();
    lease.until = until;
  }
}

// A 5xx or a missing answer says little about the message until another one
// is read after it.
function isHoldable(failed: { status?: number; network?: true }) {
  return failed.network === true || (failed.status ?? 0) >= 500;
}
