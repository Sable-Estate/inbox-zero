import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { syncImapMailbox } from "@/utils/imap/sync";
import { createMemoryLease } from "@/utils/imap/sync-lease";
import type { SyncLease } from "@/utils/imap/sync";
import type { ImapStore } from "@/utils/imap/store";
import { createTestMailbox, rawMessage } from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

async function setup(options: Parameters<typeof startFakeMailServer>[0] = {}) {
  server = await startFakeMailServer(options);
  const test = createTestMailbox(server);
  closers.push(test.source);
  const shared = { held: false, pausedUntil: 0 };
  const run = (
    extra: {
      lease?: SyncLease;
      processWaiting?: (keepLease: () => Promise<boolean>) => Promise<void>;
    } = {},
  ) =>
    syncImapMailbox({
      source: test.source,
      mailbox: test.mailbox,
      store: test.store,
      lease: extra.lease ?? createMemoryLease(shared),
      processWaiting: extra.processWaiting,
      logger: test.logger,
    });
  return { server, shared, run, ...test };
}

function rulesRunner(
  store: ImapStore,
  seen: string[],
  options: { failOn?: (id: string) => boolean; dieAfter?: number } = {},
) {
  return async (keepLease: () => Promise<boolean>) => {
    for (const row of await store.listRulesPending(1000)) {
      if (!(await keepLease())) return;
      if (options.dieAfter !== undefined && seen.length >= options.dieAfter) {
        throw new Error("the process ended");
      }
      seen.push(row.messageId);
      if (options.failOn?.(row.messageId)) {
        await store.finishRules(row.messageId, "failed", 3);
      } else {
        await store.finishRules(row.messageId, "ran", 3);
      }
    }
  };
}

const variants = [
  ["with CONDSTORE", {}],
  ["without CONDSTORE", { switches: { noCondstore: true } }],
] as const;

describe.each(variants)("reading changes %s", (_name, options) => {
  it("records the baseline first, then reports new mail once", async () => {
    const { server: s, run } = await setup(options);
    s.addMessage("INBOX", rawMessage({ subject: "Old", messageId: "<old@x>" }));
    const first = await run();
    expect(first).toMatchObject({ status: "synced", newMessageIds: [] });

    s.addMessage("INBOX", rawMessage({ subject: "New", messageId: "<new@x>" }));
    const second = await run();
    expect(second.status).toBe("synced");
    if (second.status !== "synced") return;
    expect(second.newMessageIds).toHaveLength(1);

    const third = await run();
    expect(third).toMatchObject({ status: "synced", newMessageIds: [] });
  });

  it("drops messages the server removed from what we stored", async () => {
    const { server: s, run, store } = await setup(options);
    s.addMessage("INBOX", rawMessage({ subject: "A", messageId: "<a@x>" }));
    await run();
    s.addMessage("INBOX", rawMessage({ subject: "B", messageId: "<b@x>" }));
    await run();
    expect(store.rows.size).toBe(1);
    const inbox = s.folders.get("INBOX");
    if (inbox) inbox.messages.splice(0, inbox.messages.length);
    const result = await run();
    expect(result.status === "synced" && result.removedMessageIds).toHaveLength(
      1,
    );
    expect(store.rows.size).toBe(0);
  });
});

describe("reading changes", () => {
  it("reports flag changes where the server has CONDSTORE", async () => {
    const { server: s, run } = await setup();
    const message = s.addMessage(
      "INBOX",
      rawMessage({ subject: "A", messageId: "<a@x>" }),
    );
    await run();
    const inbox = s.folders.get("INBOX");
    message.flags.add("\\Seen");
    if (inbox) {
      inbox.highestModseq += 1;
      message.modseq = inbox.highestModseq;
    }
    const result = await run();
    expect(result.status === "synced" && result.changedMessageIds).toHaveLength(
      1,
    );
  });

  it("two runs at once give one result", async () => {
    const { server: s, run } = await setup();
    await run();
    s.addMessage("INBOX", rawMessage({ subject: "New", messageId: "<n@x>" }));
    const [a, b] = await Promise.all([run(), run()]);
    const synced = [a, b].filter((r) => r.status === "synced");
    const busy = [a, b].filter((r) => r.status === "busy");
    expect(synced).toHaveLength(1);
    expect(busy).toHaveLength(1);
    const winner = synced[0];
    expect(winner?.status === "synced" && winner.newMessageIds).toHaveLength(1);
    // Nothing is reported twice afterwards.
    const after = await run();
    expect(after.status === "synced" && after.newMessageIds).toEqual([]);
  });

  it("reads a folder again when UIDVALIDITY changes and never matches old ids to new mail", async () => {
    const { server: s, run, store } = await setup();
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "Before", messageId: "<before@x>" }),
    );
    await run();
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "Before 2", messageId: "<before2@x>" }),
    );
    await run();
    const oldIds = [...store.rows.keys()];
    s.changeUidValidity("INBOX");
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "After", messageId: "<after@x>" }),
    );
    const result = await run();
    expect(result.status === "synced" && result.foldersReset).toEqual([
      "INBOX",
    ]);
    expect(result.status === "synced" && result.newMessageIds).toEqual([]);
    for (const id of oldIds) expect(store.rows.has(id)).toBe(false);
    expect([...store.rows.values()].map((r) => r.subject)).toEqual(["After"]);
    // Mail that arrives later is new again.
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "Later", messageId: "<later@x>" }),
    );
    const later = await run();
    expect(later.status === "synced" && later.newMessageIds).toHaveLength(1);
  });

  it("leaves a server that asks to slow down alone for a while", async () => {
    const {
      server: s,
      run,
      shared,
    } = await setup({ switches: { slowDown: true } });
    s.switches.slowDown = true;
    const first = await run();
    expect(first.status).toBe("paused");
    const connectionsAfterFirst = s.imapConnections.total;
    expect(shared.pausedUntil).toBeGreaterThan(Date.now());
    const second = await run();
    expect(second.status).toBe("paused");
    expect(s.imapConnections.total).toBe(connectionsAfterFirst);
  });

  it("never holds more than three connections", async () => {
    const { server: s, run } = await setup();
    await run();
    expect(s.imapConnections.max).toBeLessThanOrEqual(3);
  });
});

describe("new mail and the rules", () => {
  it("reads a large arrival in batches and hands each message to the rules once", async () => {
    const { server: s, run, store, mailbox } = await setup();
    await run();
    const sizes: number[] = [];
    const read = mailbox.readMessages.bind(mailbox);
    mailbox.readMessages = (ids, format) => {
      if (format === "full") sizes.push(ids.length);
      return read(ids, format);
    };
    for (let i = 0; i < 250; i += 1) {
      s.addMessage(
        "INBOX",
        rawMessage({ subject: `M${i}`, messageId: `<m${i}@x>` }),
      );
    }
    const seen: string[] = [];
    await run({ processWaiting: rulesRunner(store, seen) });
    expect(Math.max(...sizes)).toBeLessThanOrEqual(50);
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
    await run({ processWaiting: rulesRunner(store, seen) });
    expect(seen).toHaveLength(250);
  });

  it("takes up a run that ended between reading and the rules, each rule once", async () => {
    const { server: s, run, store } = await setup();
    await run();
    for (let i = 0; i < 5; i += 1) {
      s.addMessage(
        "INBOX",
        rawMessage({ subject: `M${i}`, messageId: `<m${i}@x>` }),
      );
    }
    const seen: string[] = [];
    await expect(
      run({ processWaiting: rulesRunner(store, seen, { dieAfter: 2 }) }),
    ).rejects.toThrow();
    expect(seen).toHaveLength(2);
    await run({ processWaiting: rulesRunner(store, seen) });
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("gives up on a message that fails again and again", async () => {
    const { server: s, run, store } = await setup();
    await run();
    s.addMessage("INBOX", rawMessage({ subject: "Bad", messageId: "<b@x>" }));
    const seen: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      await run({
        processWaiting: rulesRunner(store, seen, { failOn: () => true }),
      });
    }
    expect(seen).toHaveLength(3);
    expect(await store.listRulesPending(10)).toEqual([]);
  });

  it("keeps mail of the Sent folder away from the rules but still indexes it", async () => {
    const { server: s, run, store } = await setup();
    await run();
    s.addMessage(
      "Sent",
      rawMessage({ subject: "Mine", messageId: "<mine@x>" }),
    );
    const seen: string[] = [];
    const result = await run({ processWaiting: rulesRunner(store, seen) });
    expect(result.status === "synced" && result.newMessageIds).toEqual([]);
    expect(seen).toEqual([]);
    expect([...store.rows.values()].map((r) => r.subject)).toEqual(["Mine"]);
  });

  it("a run longer than the lease does not let a second one read the same mail", async () => {
    const { server: s, run, store, mailbox } = await setup();
    await run();
    for (let i = 0; i < 250; i += 1) {
      s.addMessage(
        "INBOX",
        rawMessage({ subject: `M${i}`, messageId: `<m${i}@x>` }),
      );
    }
    let clock = 0;
    let holder: number | null = null;
    const LEASE = 5 * 60_000;
    const leaseFor = (id: number): SyncLease => ({
      async acquire() {
        if (holder !== null && holder > clock) return "busy";
        holder = clock + LEASE;
        return "acquired";
      },
      async renew() {
        holder = clock + LEASE;
        return true;
      },
      async release() {
        holder = null;
      },
      async pause() {},
    });
    const second: string[] = [];
    const read = mailbox.readMessages.bind(mailbox);
    mailbox.readMessages = async (ids, format) => {
      const out = await read(ids, format);
      // Every message takes three seconds, so the whole run outlasts the lease.
      clock += ids.length * 3000;
      if ((await leaseFor(2).acquire()) === "acquired") second.push("took it");
      return out;
    };
    await run({ lease: leaseFor(1) });
    expect(second).toEqual([]);
  });
});
