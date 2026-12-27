import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { syncImapMailbox } from "@/utils/imap/sync";
import { createMemoryLease } from "@/utils/imap/sync-lease";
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
  const run = () =>
    syncImapMailbox({
      source: test.source,
      mailbox: test.mailbox,
      store: test.store,
      lease: createMemoryLease(shared),
      logger: test.logger,
    });
  return { server, shared, run, ...test };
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
