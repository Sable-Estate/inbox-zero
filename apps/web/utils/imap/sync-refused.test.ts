import { afterEach, describe, expect, it, vi } from "vitest";
import { folderLogId } from "@/utils/imap/errors";
import {
  type FakeFault,
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { syncImapMailbox, type SyncResult } from "@/utils/imap/sync";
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

async function setup() {
  server = await startFakeMailServer();
  const s = server;
  const test = createTestMailbox(s);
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
  let counter = 0;
  const add = (folder: string, flags?: string[]) => {
    counter += 1;
    return s.addMessage(
      folder,
      rawMessage({ subject: `M${counter}`, messageId: `<m${counter}@x>` }),
      { flags },
    );
  };
  const subjects = () =>
    [...test.store.rows.values()].map((r) => r.subject).sort();
  const folderState = async (folder: string) =>
    (await test.store.getSyncState())?.folders[folder];
  return { server: s, run, add, subjects, folderState, ...test };
}

function synced(result: SyncResult) {
  if (result.status !== "synced") throw new Error(`run was ${result.status}`);
  return result;
}

describe("a refused SEARCH", () => {
  it("in the new-mail search leaves the new message for the next run", async () => {
    const { server: s, run, add, subjects, folderState } = await setup();
    add("INBOX");
    await run();
    add("INBOX");
    await run();
    add("INBOX");
    const before = await folderState("INBOX");
    s.addFault({ command: "SEARCH", action: "refuse", folder: "INBOX" });

    const refused = synced(await run());
    expect(await folderState("INBOX")).toEqual(before);
    expect(subjects()).toEqual(["M2"]);
    expect(refused.newMessageIds).toEqual([]);
    expect(refused.failedFolders).toEqual(["INBOX"]);

    const next = synced(await run());
    expect(next.failedFolders).toEqual([]);
    expect(next.newMessageIds).toHaveLength(1);
    expect(subjects()).toEqual(["M2", "M3"]);
    expect(synced(await run()).newMessageIds).toEqual([]);
  });

  it("in the removal check deletes nothing, and the next run removes only what is gone", async () => {
    const { server: s, run, add, subjects, store } = await setup();
    add("INBOX");
    await run();
    add("INBOX");
    add("INBOX");
    await run();
    expect(subjects()).toEqual(["M2", "M3"]);
    const inbox = s.folders.get("INBOX");
    inbox?.messages.splice(1, 1);
    s.addFault({ command: "SEARCH", action: "refuse", folder: "INBOX" });

    const refused = synced(await run());
    expect(subjects()).toEqual(["M2", "M3"]);
    expect(refused.removedMessageIds).toEqual([]);
    expect(refused.failedFolders).toEqual(["INBOX"]);

    const next = synced(await run());
    expect(next.removedMessageIds).toHaveLength(1);
    expect(subjects()).toEqual(["M3"]);
    expect(store.rows.size).toBe(1);
  });
});

describe("a read refused part way", () => {
  it("in the second batch keeps the first batch and skips nothing", async () => {
    const { server: s, run, add, mailbox } = await setup();
    await run();
    for (let i = 0; i < 120; i += 1) add("INBOX");
    const read: string[] = [];
    const original = mailbox.readMessages.bind(mailbox);
    mailbox.readMessages = async (...args) => {
      const out = await original(...args);
      if (args[1] === "full") read.push(...out.map((m) => m.id));
      return out;
    };
    s.addFault({
      command: "FETCH",
      action: "refuse",
      folder: "INBOX",
      when: { nth: 2 },
    });

    const first = synced(await run());
    expect(first.failedFolders).toEqual(["INBOX"]);
    expect(first.newMessageIds).toHaveLength(50);
    const second = synced(await run());
    expect(second.failedFolders).toEqual([]);
    expect(second.newMessageIds).toHaveLength(70);
    expect(read).toHaveLength(120);
    expect(new Set(read).size).toBe(120);
  });

  const folderFaults: Array<[string, FakeFault]> = [
    ["a refused SELECT", { command: "SELECT", action: "refuse" }],
    ["a refused STATUS", { command: "STATUS", action: "refuse" }],
    ["a refused FETCH", { command: "FETCH", action: "refuse" }],
    ["a STATUS without UIDNEXT", { command: "STATUS", action: "noUidNext" }],
  ];
  it.each(folderFaults)("%s fails that folder only", async (_name, fault) => {
    const { server: s, run, add, subjects, folderState } = await setup();
    await run();
    add("INBOX");
    add("Sent");
    const before = await folderState("INBOX");
    s.addFault({ ...fault, folder: "INBOX" });

    const result = synced(await run());
    expect(result.failedFolders).toEqual(["INBOX"]);
    expect(subjects()).toEqual(["M2"]);
    expect(await folderState("INBOX")).toEqual(before);

    const next = synced(await run());
    expect(next.failedFolders).toEqual([]);
    expect(next.newMessageIds).toHaveLength(1);
    expect(subjects()).toEqual(["M1", "M2"]);
  });

  it("a LIST without folders ends the run", async () => {
    const { server: s, run, add } = await setup();
    await run();
    add("INBOX");
    s.addFault({ command: "LIST", action: "noFolders" });
    await expect(run()).rejects.toThrow();
    expect(synced(await run()).newMessageIds).toHaveLength(1);
  });

  it("a refused reread after renumbering keeps the old UIDVALIDITY", async () => {
    const { server: s, run, add, folderState } = await setup();
    add("INBOX");
    await run();
    const before = await folderState("INBOX");
    s.changeUidValidity("INBOX");
    add("INBOX");
    s.addFault({ command: "FETCH", action: "refuse", folder: "INBOX" });

    const refused = synced(await run());
    expect(refused.failedFolders).toEqual(["INBOX"]);
    expect(refused.foldersReset).toEqual([]);
    expect(await folderState("INBOX")).toEqual(before);

    const next = synced(await run());
    expect(next.foldersReset).toEqual(["INBOX"]);
    expect((await folderState("INBOX"))?.uidValidity).toBe(
      s.folders.get("INBOX")?.uidValidity,
    );
  });
});

describe("a connection dropped during a read", () => {
  const drops: FakeFault[] = [
    { command: "SEARCH", action: "drop", folder: "INBOX" },
    { command: "STATUS", action: "drop", folder: "INBOX" },
    { command: "FETCH", action: "drop", folder: "INBOX", when: { nth: 2 } },
  ];
  it.each(
    drops,
  )("($command) ends the run and the next one is complete", async (fault) => {
    const { server: s, run, add, folderState } = await setup();
    await run();
    for (let i = 0; i < 60; i += 1) add("INBOX");
    s.addFault(fault);

    await expect(run()).rejects.toThrow();
    const saved = await folderState("INBOX");
    // Only a finished batch moves the folder on.
    expect([1, 51]).toContain(saved?.uidNext);

    const next = synced(await run());
    expect(next.failedFolders).toEqual([]);
    expect(next.newMessageIds).toHaveLength(saved?.uidNext === 51 ? 10 : 60);
    expect((await folderState("INBOX"))?.uidNext).toBe(61);
  });
});

describe("one folder refused while the other syncs", () => {
  it.each([
    ["INBOX", "Sent"],
    ["Sent", "INBOX"],
  ])("%s refused, %s read", async (refused, other) => {
    const { server: s, run, add, store, folderState } = await setup();
    await run();
    add("INBOX");
    add("Sent");
    const before = await folderState(refused);
    s.addFault({
      command: "SEARCH",
      action: "refuse",
      folder: refused,
      when: "always",
    });

    const result = synced(await run());
    expect(result.failedFolders).toEqual([refused]);
    expect(await folderState(refused)).toEqual(before);
    expect([...store.rows.values()].map((r) => r.folder)).toEqual([other]);
    expect(result.newMessageIds).toHaveLength(other === "INBOX" ? 1 : 0);
  });
});

describe("an empty answer in a folder that is not empty", () => {
  it("with a deleted message among the new mail fails the folder", async () => {
    const { server: s, run, add, subjects, folderState } = await setup();
    add("INBOX");
    await run();
    add("INBOX");
    add("INBOX", ["\\Deleted"]);
    s.addFault({ command: "SEARCH", action: "empty", folder: "INBOX" });
    const before = await folderState("INBOX");

    const result = synced(await run());
    expect(await folderState("INBOX")).toEqual(before);
    expect(subjects()).toEqual([]);
    expect(result.failedFolders).toEqual(["INBOX"]);

    const next = synced(await run());
    expect(next.failedFolders).toEqual([]);
    expect(subjects()).toEqual(["M2"]);
  });

  it("with a deleted message among live mail deletes nothing", async () => {
    const { server: s, run, add, subjects } = await setup();
    add("INBOX");
    await run();
    add("INBOX");
    const marked = add("INBOX");
    await run();
    expect(subjects()).toEqual(["M2", "M3"]);
    marked.flags.add("\\Deleted");
    s.folders.get("INBOX")?.messages.splice(0, 1);
    s.addFault({ command: "SEARCH", action: "empty", folder: "INBOX" });

    const result = synced(await run());
    expect(subjects()).toEqual(["M2", "M3"]);
    expect(result.failedFolders).toEqual(["INBOX"]);

    const next = synced(await run());
    expect(next.failedFolders).toEqual([]);
    expect(subjects()).toEqual(["M2"]);
  });

  it("a folder whose messages are all marked deleted syncs", async () => {
    const { server: s, run, add, subjects } = await setup();
    add("INBOX");
    await run();
    const second = add("INBOX");
    await run();
    expect(subjects()).toEqual(["M2"]);
    second.flags.add("\\Deleted");
    add("INBOX", ["\\Deleted"]);
    s.folders.get("INBOX")?.messages.splice(0, 1);

    const result = synced(await run());
    expect(result.failedFolders).toEqual([]);
    expect(result.removedMessageIds).toHaveLength(1);
    expect(subjects()).toEqual([]);
  });

  it("new mail expunged before the sync, with older mail there, does not fail the folder", async () => {
    const { server: s, run, add, folderState } = await setup();
    add("INBOX");
    await run();
    add("INBOX");
    s.folders.get("INBOX")?.messages.splice(1, 1);

    const result = synced(await run());
    expect(result.failedFolders).toEqual([]);
    expect(result.newMessageIds).toEqual([]);
    expect((await folderState("INBOX"))?.uidNext).toBe(3);
  });
});

describe("a FETCH answer without the message body", () => {
  it("once fails the folder by name, keeps its position and the next run reads the mail", async () => {
    const { server: s, run, add, subjects, folderState } = await setup();
    await run();
    add("INBOX");
    const before = await folderState("INBOX");
    s.addFault({ command: "FETCH", action: "noBody", folder: "INBOX" });

    const missing = synced(await run());
    expect(missing.failedFolders).toEqual(["INBOX"]);
    expect(missing.newMessageIds).toEqual([]);
    expect(subjects()).toEqual([]);
    expect(await folderState("INBOX")).toEqual({
      ...before,
      bodyMissingTries: 1,
    });

    const next = synced(await run());
    expect(next.failedFolders).toEqual([]);
    expect(next.newMessageIds).toHaveLength(1);
    expect(subjects()).toEqual(["M1"]);
    expect((await folderState("INBOX"))?.bodyMissingTries).toBeUndefined();
  });

  it("always is given up after the tries a bad message gets, and stored from its headers as incomplete", async () => {
    const { server: s, run, add, subjects, folderState, store } = await setup();
    await run();
    add("INBOX");
    const before = await folderState("INBOX");
    s.addFault({
      command: "FETCH",
      action: "noBody",
      folder: "INBOX",
      when: "always",
    });

    for (const tries of [1, 2]) {
      const result = synced(await run());
      expect(result.failedFolders).toEqual(["INBOX"]);
      expect(await folderState("INBOX")).toEqual({
        ...before,
        bodyMissingTries: tries,
      });
    }

    const third = synced(await run());
    expect(third.failedFolders).toEqual([]);
    expect(third.newMessageIds).toHaveLength(1);
    expect(subjects()).toEqual(["M1"]);
    expect([...store.rows.values()].map((r) => r.bodyMissing)).toEqual([true]);
    const after = await folderState("INBOX");
    expect(after?.uidNext).toBe(s.folders.get("INBOX")?.uidNext);
    expect(after?.bodyMissingTries).toBeUndefined();

    add("INBOX");
    s.faults.length = 0;
    const fourth = synced(await run());
    expect(fourth.newMessageIds).toHaveLength(1);
    expect(subjects()).toEqual(["M1", "M2"]);
  });

  it("without headers either stores nothing and hands nothing to the rules", async () => {
    const { server: s, run, add, folderState, store } = await setup();
    await run();
    add("INBOX");
    s.addFault({
      command: "FETCH",
      action: "noContent",
      folder: "INBOX",
      when: "always",
    });

    for (const tries of [1, 2]) {
      const result = synced(await run());
      expect(result.failedFolders).toEqual(["INBOX"]);
      expect((await folderState("INBOX"))?.bodyMissingTries).toBe(tries);
    }

    const third = synced(await run());
    expect(third.failedFolders).toEqual([]);
    expect(third.newMessageIds).toEqual([]);
    expect(store.rows.size).toBe(0);
    expect(await store.listRulesPending(10)).toEqual([]);
    expect((await folderState("INBOX"))?.uidNext).toBe(
      s.folders.get("INBOX")?.uidNext,
    );
  });

  it("for a message removed in between moves on without it", async () => {
    const { server: s, run, add, subjects, folderState } = await setup();
    await run();
    add("INBOX");
    s.addFault({
      command: "FETCH",
      action: "noBodyThenGone",
      folder: "INBOX",
    });

    const result = synced(await run());
    expect(result.failedFolders).toEqual([]);
    expect(result.newMessageIds).toEqual([]);
    expect(subjects()).toEqual([]);
    expect((await folderState("INBOX"))?.bodyMissingTries).toBeUndefined();

    add("INBOX");
    expect(synced(await run()).newMessageIds).toHaveLength(1);
    expect(subjects()).toEqual(["M2"]);
  });
});

describe("a refused flag-change read", () => {
  it("after the new mail keeps that mail and reports the changes next run", async () => {
    const { server: s, run, add, folderState, mailbox } = await setup();
    const first = add("INBOX");
    await run();
    const before = await folderState("INBOX");
    expect(before?.highestModseq).toBeDefined();
    const [firstId] = (await mailbox.listFolder("INBOX", { limit: 5 }))
      .messages;
    await mailbox.setFlags([firstId?.id ?? ""], { add: ["\\Flagged"] });
    expect(first.flags.has("\\Flagged")).toBe(true);
    add("INBOX");
    // The first FETCH of the run reads the new mail; the second asks
    // CHANGEDSINCE.
    s.addFault({
      command: "FETCH",
      action: "refuse",
      folder: "INBOX",
      when: { nth: 2 },
    });

    const refused = synced(await run());
    expect(refused.failedFolders).toEqual(["INBOX"]);
    expect(refused.newMessageIds).toHaveLength(1);
    expect(refused.changedMessageIds).toEqual([]);
    const saved = await folderState("INBOX");
    expect(saved?.uidNext).toBe(3);
    expect(saved?.highestModseq).toBe(before?.highestModseq);

    const next = synced(await run());
    expect(next.failedFolders).toEqual([]);
    expect(next.newMessageIds).toEqual([]);
    expect(next.changedMessageIds).toContain(firstId?.id);
  });
});

describe("a folder renumbered between STATUS and the new-mail search", () => {
  it("fails the folder, stores nothing under the new numbers and resets next run", async () => {
    const { server: s, run, add, folderState, source, store } = await setup();
    add("INBOX");
    await run();
    add("INBOX");
    const before = await folderState("INBOX");
    const statusCount = () =>
      s.folderCommands.filter(
        (c) => c.command === "STATUS" && c.folder === "INBOX",
      ).length;
    // The next use after the run's own STATUS of INBOX is the search.
    const statusBefore = statusCount();
    const use = source.use.bind(source);
    let renumbered = false;
    source.use = (fn) => {
      if (statusCount() === statusBefore + 1 && !renumbered) {
        renumbered = true;
        s.changeUidValidity("INBOX");
        add("INBOX");
      }
      return use(fn);
    };

    const result = synced(await run());
    expect(renumbered).toBe(true);
    expect(result.failedFolders).toEqual(["INBOX"]);
    expect(result.newMessageIds).toEqual([]);
    expect(await folderState("INBOX")).toEqual(before);
    expect(store.rows.size).toBe(0);

    const next = synced(await run());
    expect(next.foldersReset).toEqual(["INBOX"]);
    expect((await folderState("INBOX"))?.uidValidity).toBe(
      s.folders.get("INBOX")?.uidValidity,
    );
  });
});

describe("warnings of a sync", () => {
  it("name the error by its code and the folder by its id, never by its name", async () => {
    const { server: s, run, add, logger } = await setup();
    await run();
    add("INBOX");
    s.addFault({ command: "SEARCH", action: "refuse", folder: "INBOX" });
    const warn = vi.spyOn(logger, "warn");

    synced(await run());

    expect(warn.mock.calls).toEqual([
      [
        "The mail server refused to read a folder",
        { error: "read_refused", folder: folderLogId("INBOX") },
      ],
    ]);
  });

  it("for a message stored from its headers name the folder by its id", async () => {
    const { server: s, run, add, logger } = await setup();
    await run();
    add("INBOX");
    s.addFault({
      command: "FETCH",
      action: "noBody",
      folder: "INBOX",
      when: "always",
    });
    await run();
    await run();
    const warn = vi.spyOn(logger, "warn");

    synced(await run());

    expect(warn.mock.calls).toEqual([
      [
        "Storing messages the server gives no body for",
        { tries: 3, folder: folderLogId("INBOX") },
      ],
    ]);
  });
});
