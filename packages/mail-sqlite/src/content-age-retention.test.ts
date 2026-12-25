import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ONE_DAY_MS } from "@inboxzero/mail-core/retention";
import type { ProviderChange } from "@inboxzero/mail-core/sync";
import type { SqliteDriver } from "./driver";
import { createNodeSqliteDriver } from "./node-sqlite";
import { createSqliteMailStore } from "./store";

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);

describe("expired message content eviction", () => {
  it("keeps a text one day younger than 12 months and removes one day older, including on 29 February", async () => {
    for (const nowMs of [
      NOW,
      Date.UTC(2024, 1, 29, 12, 0, 0),
      Date.UTC(2025, 1, 28, 12, 0, 0),
      Date.UTC(2025, 2, 1, 12, 0, 0),
    ]) {
      const driver = createNodeSqliteDriver();
      const store = await createSqliteMailStore(driver);
      const cutoff =
        nowMs === Date.UTC(2024, 1, 29, 12, 0, 0)
          ? Date.UTC(2023, 1, 28, 12, 0, 0)
          : new Date(nowMs).setUTCFullYear(
              new Date(nowMs).getUTCFullYear() - 1,
            );
      await seedMessages(store, "acc-1", [
        {
          id: "older",
          receivedAtMs: cutoff - ONE_DAY_MS,
          body: "old body token",
        },
        {
          id: "exact",
          receivedAtMs: cutoff,
          body: "boundary body token",
        },
        {
          id: "younger",
          receivedAtMs: cutoff + ONE_DAY_MS,
          body: "young body token",
        },
      ]);

      const result = await store.evictExpiredContent({ nowMs });
      expect(result).toMatchObject({
        evictedBodies: 1,
        remaining: false,
        accountIds: ["acc-1"],
      });
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "exact",
        "younger",
      ]);
      await store.close();
    }
  });

  it("removes oldest rows first in batches of 100 and leaves a second run right after a no-op", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    const messages = Array.from({ length: 250 }, (_, index) => ({
      id: `m-${String(index).padStart(3, "0")}`,
      receivedAtMs: Date.UTC(2024, 0, 1) + index * 1000,
      body: `body-${index}`,
    }));
    await seedMessages(store, "acc-1", messages);

    const first = await store.evictExpiredContent({ nowMs: NOW });
    expect(first).toMatchObject({
      evictedBodies: 100,
      remaining: true,
      accountIds: ["acc-1"],
    });
    expect(await storedBodyIds(driver, "acc-1")).toHaveLength(150);
    expect(await storedBodyIds(driver, "acc-1")).not.toContain("m-000");
    expect(await storedBodyIds(driver, "acc-1")).not.toContain("m-099");
    expect(await storedBodyIds(driver, "acc-1")).toContain("m-100");

    const second = await store.evictExpiredContent({ nowMs: NOW });
    expect(second).toMatchObject({
      evictedBodies: 100,
      remaining: true,
      accountIds: ["acc-1"],
    });

    const third = await store.evictExpiredContent({ nowMs: NOW });
    expect(third).toMatchObject({
      evictedBodies: 50,
      remaining: false,
      accountIds: ["acc-1"],
    });
    expect(await storedBodyIds(driver, "acc-1")).toEqual([]);

    const beforeNoop = await store.inspect();
    const fourth = await store.evictExpiredContent({ nowMs: NOW });
    expect(fourth).toEqual({
      evictedBodies: 0,
      remaining: false,
      accountIds: [],
      conversationIds: [],
    });
    expect((await store.inspect()).revision).toEqual(beforeNoop.revision);
    await store.close();
  });

  it("keeps the removed mail in the list, searchable by subject and sender, without matching body-only words or touching other mails", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    await seedMessages(store, "acc-1", [
      {
        id: "m-old",
        conversationId: "c-old",
        receivedAtMs: Date.UTC(2024, 5, 1),
        subject: "Annual budget review",
        preview: "Summary attached",
        from: "grace@example.com",
        to: ["me@example.com"],
        labelIds: ["INBOX", "Finance"],
        body: "xylophone secret paragraph",
      },
      {
        id: "m-new",
        conversationId: "c-new",
        receivedAtMs: Date.UTC(2026, 10, 1),
        subject: "Recent note",
        preview: "Hello there",
        from: "ada@example.com",
        to: ["me@example.com"],
        labelIds: ["INBOX"],
        body: "quokka fresh paragraph",
      },
    ]);
    while ((await store.indexSearchBacklog()).remaining) {
      // wait for index completion
    }

    expect(await searchIds(store, "xylophone")).toEqual(["c-old"]);
    expect(await searchIds(store, "quokka")).toEqual(["c-new"]);

    const evicted = await store.evictExpiredContent({ nowMs: NOW });
    expect(evicted.evictedBodies).toBe(1);

    const inbox = await store.readMailboxView({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    expect(inbox.view.conversations.map((c) => c.key.conversationId)).toEqual([
      "c-new",
      "c-old",
    ]);
    const oldConversation = inbox.view.conversations.find(
      (c) => c.key.conversationId === "c-old",
    );
    expect(oldConversation).toMatchObject({
      subject: "Annual budget review",
      preview: "Summary attached",
      senders: ["grace@example.com"],
      to: "me@example.com",
      labelIds: ["INBOX", "Finance"],
    });

    expect(await searchIds(store, "budget")).toEqual(["c-old"]);
    expect(await searchIds(store, "grace@example.com")).toEqual(["c-old"]);
    expect(await searchIds(store, "xylophone")).toEqual([]);
    expect(await searchIds(store, "quokka")).toEqual(["c-new"]);
    await store.close();
  });

  it("updates coverage only for accounts that had a text removed", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    await seedMessages(store, "acc-old", [
      {
        id: "m-old",
        receivedAtMs: Date.UTC(2024, 0, 1),
        body: "ancient text",
      },
    ]);
    await seedMessages(store, "acc-fresh", [
      {
        id: "m-fresh",
        receivedAtMs: Date.UTC(2026, 11, 1),
        body: "fresh text",
      },
    ]);
    await driver.write((tx) =>
      tx.execute(
        "UPDATE coverage SET content = 'complete', indexed_content = 'complete'",
      ),
    );

    const result = await store.evictExpiredContent({ nowMs: NOW });
    expect(result).toMatchObject({
      evictedBodies: 1,
      remaining: false,
      accountIds: ["acc-old"],
    });

    const oldDiag = await store.getDiagnostics("acc-old");
    const freshDiag = await store.getDiagnostics("acc-fresh");
    expect(oldDiag.coverage[0]).toMatchObject({
      content: "partial",
      indexedContent: "partial",
    });
    expect(freshDiag.coverage[0]).toMatchObject({
      content: "complete",
      indexedContent: "complete",
    });
    expect(await storedBodyIds(driver, "acc-old")).toEqual([]);
    expect(await storedBodyIds(driver, "acc-fresh")).toEqual(["m-fresh"]);
    await store.close();
  });

  it("removes nothing new when the clock jumps backward", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    await seedMessages(store, "acc-1", [
      {
        id: "m-old",
        receivedAtMs: Date.UTC(2024, 6, 1),
        body: "old text",
      },
      {
        id: "m-mid",
        receivedAtMs: Date.UTC(2026, 0, 15),
        body: "mid text",
      },
    ]);

    const first = await store.evictExpiredContent({ nowMs: NOW });
    expect(first.evictedBodies).toBe(1);
    expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-mid"]);

    const jumpedBack = await store.evictExpiredContent({
      nowMs: NOW - 60 * ONE_DAY_MS,
    });
    expect(jumpedBack).toEqual({
      evictedBodies: 0,
      remaining: false,
      accountIds: [],
      conversationIds: [],
    });
    expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-mid"]);
    await store.close();
  });

  it("keeps drafts with attachments, queued sends, waiting operations, and open conversations", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    const oldMs = Date.UTC(2024, 0, 1);
    await seedMessages(store, "acc-1", [
      {
        id: "m-draft",
        conversationId: "c-draft",
        receivedAtMs: oldMs,
        roles: ["draft"],
        body: "draft body",
        attachments: [
          {
            attachmentId: "att-draft-1",
            filename: "notes.pdf",
            mimeType: "application/pdf",
            size: 123,
            inline: false,
          },
        ],
      },
      {
        id: "m-reply-target",
        conversationId: "c-reply",
        receivedAtMs: oldMs + 1000,
        body: "replied-to old body",
      },
      {
        id: "m-waiting-op",
        conversationId: "c-waiting-op",
        receivedAtMs: oldMs + 2000,
        body: "queued archive target body",
      },
      {
        id: "m-open",
        conversationId: "c-open",
        receivedAtMs: oldMs + 3000,
        body: "currently open body",
      },
      {
        id: "m-evict",
        conversationId: "c-evict",
        receivedAtMs: oldMs + 4000,
        body: "disposable old body",
      },
    ]);

    const saved = await store.saveDraft({
      key: { accountId: "acc-1", draftId: "d-queued" },
      expectedRevision: null,
      content: {
        to: ["ada@example.com"],
        cc: [],
        bcc: [],
        subject: "Reply to old thread",
        editableHtml: "<p>Queued reply</p>",
        quotedHtml: "",
        conversationId: "c-reply",
      },
    });
    if (saved.status !== "saved") throw new Error("expected saved draft");
    await store.admitSend({
      commandId: "send-1",
      draft: { accountId: "acc-1", draftId: "d-queued" },
      draftRevision: saved.draftRevision,
      replyTo: { accountId: "acc-1", messageId: "m-reply-target" },
    });
    await store.admitMetadata({
      accountId: "acc-1",
      commandId: "archive-1",
      targets: [{ accountId: "acc-1", messageId: "m-waiting-op" }],
      change: { kind: "archive" },
    });

    const result = await store.evictExpiredContent({
      nowMs: NOW,
      openConversations: [{ accountId: "acc-1", conversationId: "c-open" }],
    });
    expect(result).toMatchObject({
      evictedBodies: 1,
      remaining: false,
      accountIds: ["acc-1"],
    });
    expect(await storedBodyIds(driver, "acc-1")).toEqual([
      "m-draft",
      "m-open",
      "m-reply-target",
      "m-waiting-op",
    ]);
    expect(
      await store.readDraft({ accountId: "acc-1", draftId: "d-queued" }),
    ).toMatchObject({
      status: "found",
      content: { subject: "Reply to old thread" },
    });
    const draftConversation = await store.readConversation(
      { accountId: "acc-1", conversationId: "c-draft" },
      { after: null, pageSize: 10 },
      { nowMs: NOW },
    );
    expect(draftConversation.view.messages[0]?.content).toMatchObject({
      status: "available",
      attachments: [
        expect.objectContaining({
          attachmentId: "att-draft-1",
          filename: "notes.pdf",
        }),
      ],
    });

    await store.cancelOperation({
      accountId: "acc-1",
      operationId: "archive-1",
    });
    const afterCancel = await store.evictExpiredContent({
      nowMs: NOW,
      openConversations: [{ accountId: "acc-1", conversationId: "c-open" }],
    });
    expect(afterCancel.evictedBodies).toBe(1);
    expect(await storedBodyIds(driver, "acc-1")).toEqual([
      "m-draft",
      "m-open",
      "m-reply-target",
    ]);
    await store.close();
  });

  it("keeps a reopened old mail for 7 days, stamps last_opened_at_ms at most once a day, and evicts it after 7 days", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    await seedMessages(store, "acc-1", [
      {
        id: "m-old",
        conversationId: "c-old",
        receivedAtMs: Date.UTC(2024, 0, 1),
        body: "reopened body text",
      },
    ]);

    expect(
      (await store.evictExpiredContent({ nowMs: NOW })).evictedBodies,
    ).toBe(1);
    expect(await storedBodyIds(driver, "acc-1")).toEqual([]);

    await store.applyHydration({
      session: { accountId: "acc-1", generation: "g1" },
      requestId: "reopen-hydrate",
      changes: [],
      bodies: [
        {
          key: { accountId: "acc-1", messageId: "m-old" },
          version: "1",
          html: "<p>reopened body text</p>",
          text: "reopened body text",
        },
      ],
    });

    const openedAt = NOW;
    const firstRead = await store.readConversation(
      { accountId: "acc-1", conversationId: "c-old" },
      { after: null, pageSize: 10 },
      { nowMs: openedAt },
    );
    expect(firstRead.view.messages[0]?.content).toMatchObject({
      status: "available",
      html: "<p>reopened body text</p>",
    });
    expect(await readLastOpenedAt(driver, "acc-1", "m-old")).toBe(openedAt);

    // Reading again within 24 hours does not rewrite last_opened_at_ms.
    await store.readConversation(
      { accountId: "acc-1", conversationId: "c-old" },
      { after: null, pageSize: 10 },
      { nowMs: openedAt + 12 * 60 * 60 * 1000 },
    );
    expect(await readLastOpenedAt(driver, "acc-1", "m-old")).toBe(openedAt);

    // Stays for 7 days from the opening.
    expect(
      (
        await store.evictExpiredContent({
          nowMs: openedAt + 6 * ONE_DAY_MS,
        })
      ).evictedBodies,
    ).toBe(0);
    expect(
      (
        await store.evictExpiredContent({
          nowMs: openedAt + 7 * ONE_DAY_MS,
        })
      ).evictedBodies,
    ).toBe(0);
    expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-old"]);

    // Still protected while open on screen even past 7 days.
    expect(
      (
        await store.evictExpiredContent({
          nowMs: openedAt + 10 * ONE_DAY_MS,
          openConversations: [{ accountId: "acc-1", conversationId: "c-old" }],
        })
      ).evictedBodies,
    ).toBe(0);

    // Once closed and past 7 days, it goes.
    expect(
      (
        await store.evictExpiredContent({
          nowMs: openedAt + 7 * ONE_DAY_MS + 1,
        })
      ).evictedBodies,
    ).toBe(1);
    expect(await storedBodyIds(driver, "acc-1")).toEqual([]);
    await store.close();
  });

  it("migrates an existing store with data to add last_opened_at_ms without losing content", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mail-age-migration-"));
    const path = join(directory, "mailbox.sqlite");
    try {
      const firstStore = await createSqliteMailStore(
        createNodeSqliteDriver(path),
      );
      await seedMessages(firstStore, "acc-1", [
        {
          id: "m-old",
          conversationId: "c-old",
          receivedAtMs: Date.UTC(2024, 0, 1),
          body: "persisted old body",
        },
        {
          id: "m-recent",
          conversationId: "c-recent",
          receivedAtMs: Date.UTC(2026, 11, 1),
          body: "persisted recent body",
        },
      ]);
      await firstStore.close();

      // Reconstruct pre-migration-15 table shape with existing data intact.
      const db = new DatabaseSync(path);
      try {
        db.exec(`
          CREATE TABLE message_content_legacy (
            account_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            version TEXT,
            html TEXT,
            text TEXT,
            attachments_json TEXT,
            is_meeting_invitation INTEGER NOT NULL DEFAULT 0 CHECK (is_meeting_invitation IN (0, 1)),
            PRIMARY KEY (account_id, message_id)
          );
          INSERT INTO message_content_legacy(account_id, message_id, version, html, text, attachments_json, is_meeting_invitation)
            SELECT account_id, message_id, version, html, text, attachments_json, is_meeting_invitation
            FROM message_content;
          DROP TABLE message_content;
          ALTER TABLE message_content_legacy RENAME TO message_content;
          DELETE FROM schema_migrations WHERE id = 15;
        `);
      } finally {
        db.close();
      }

      const driver = createNodeSqliteDriver(path);
      const reopened = await createSqliteMailStore(driver);
      const migrations = await driver.read((tx) =>
        tx.query("SELECT id, name FROM schema_migrations WHERE id = 15"),
      );
      expect(migrations).toEqual([
        { id: 15, name: "0015-message-content-last-opened" },
      ]);
      expect(await readLastOpenedAt(driver, "acc-1", "m-old")).toBeNull();
      expect(await readLastOpenedAt(driver, "acc-1", "m-recent")).toBeNull();

      // Reading the recent message preserves its body and stamps last_opened_at_ms.
      const recent = await reopened.readConversation(
        { accountId: "acc-1", conversationId: "c-recent" },
        { after: null, pageSize: 10 },
        { nowMs: NOW },
      );
      expect(recent.view.messages[0]?.content).toMatchObject({
        status: "available",
        html: "<p>persisted recent body</p>",
      });
      await driver.write(async () => {});
      expect(await readLastOpenedAt(driver, "acc-1", "m-recent")).toBe(NOW);

      // Eviction removes only the unopened old message.
      expect(
        (await reopened.evictExpiredContent({ nowMs: NOW })).evictedBodies,
      ).toBe(1);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-recent"]);
      await reopened.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("still opens a stored mail with its text when the opening-date write fails", async () => {
    const baseDriver = createNodeSqliteDriver();
    let failWrites = false;
    const driver: SqliteDriver = {
      read: (work) => baseDriver.read(work),
      write: (work) => {
        if (failWrites) {
          return Promise.reject(
            Object.assign(new Error("database or disk is full"), {
              code: "SQLITE_FULL",
            }),
          );
        }
        return baseDriver.write(work);
      },
      close: () => baseDriver.close(),
    };
    const store = await createSqliteMailStore(driver);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await seedMessages(store, "acc-1", [
        {
          id: "m-stored",
          conversationId: "c-stored",
          receivedAtMs: Date.UTC(2024, 0, 1),
          body: "readable on full disk",
        },
      ]);

      failWrites = true;
      const view = await store.readConversation(
        { accountId: "acc-1", conversationId: "c-stored" },
        { after: null, pageSize: 10 },
        { nowMs: NOW },
      );
      expect(view.view.messages[0]?.content).toMatchObject({
        status: "available",
        html: "<p>readable on full disk</p>",
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      expect(
        await readLastOpenedAt(baseDriver, "acc-1", "m-stored"),
      ).toBeNull();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      failWrites = false;
      await store.close();
    }
  });

  it("opens a stored mail at once when the opening-date write hangs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mail-age-hang-"));
    const path = join(directory, "mailbox.sqlite");
    const baseDriver = createNodeSqliteDriver(path);
    let blockWrites = false;
    let writeStarted = false;
    let writeFinished = false;
    let releaseWrite = () => {};
    const blockedGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const driver: SqliteDriver = {
      read: (work) => baseDriver.read(work),
      write: (work) => {
        if (!blockWrites) return baseDriver.write(work);
        writeStarted = true;
        return blockedGate
          .then(() => baseDriver.write(work))
          .finally(() => {
            writeFinished = true;
          });
      },
      close: () => baseDriver.close(),
    };
    const store = await createSqliteMailStore(driver);
    try {
      await seedMessages(store, "acc-1", [
        {
          id: "m-hang",
          conversationId: "c-hang",
          receivedAtMs: Date.UTC(2024, 0, 1),
          body: "opens without waiting for write",
        },
      ]);

      blockWrites = true;
      const opened = await Promise.race([
        store.readConversation(
          { accountId: "acc-1", conversationId: "c-hang" },
          { after: null, pageSize: 10 },
          { nowMs: NOW },
        ),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("readConversation waited on write")),
            200,
          ),
        ),
      ]);
      expect(opened.view.messages[0]?.content).toMatchObject({
        status: "available",
        html: "<p>opens without waiting for write</p>",
      });
      expect(writeStarted).toBe(true);
      expect(writeFinished).toBe(false);
    } finally {
      blockWrites = false;
      releaseWrite();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("writes the opening date once when a mail is opened twice in a day", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mail-age-once-"));
    const path = join(directory, "mailbox.sqlite");
    const baseDriver = createNodeSqliteDriver(path);
    let writeCalls = 0;
    const driver: SqliteDriver = {
      read: (work) => baseDriver.read(work),
      write: (work) => {
        writeCalls += 1;
        return baseDriver.write(work);
      },
      close: () => baseDriver.close(),
    };
    const store = await createSqliteMailStore(driver);
    try {
      await seedMessages(store, "acc-1", [
        {
          id: "m-daily",
          conversationId: "c-daily",
          receivedAtMs: Date.UTC(2024, 0, 1),
          body: "opened twice today",
        },
      ]);
      writeCalls = 0;

      // Two reads back-to-back in the same day trigger only one write.
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-daily" },
        { after: null, pageSize: 10 },
        { nowMs: NOW },
      );
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-daily" },
        { after: null, pageSize: 10 },
        { nowMs: NOW + 60_000 },
      );
      await baseDriver.write(async () => {});
      expect(writeCalls).toBe(1);
      expect(await readLastOpenedAt(baseDriver, "acc-1", "m-daily")).toBe(NOW);

      // Reading again later the same day writes nothing.
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-daily" },
        { after: null, pageSize: 10 },
        { nowMs: NOW + 12 * 60 * 60 * 1000 },
      );
      await baseDriver.write(async () => {});
      expect(writeCalls).toBe(1);
      expect(await readLastOpenedAt(baseDriver, "acc-1", "m-daily")).toBe(NOW);

      // Reading the next day writes the updated date once.
      const nextDay = NOW + ONE_DAY_MS;
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-daily" },
        { after: null, pageSize: 10 },
        { nowMs: nextDay },
      );
      await baseDriver.write(async () => {});
      expect(writeCalls).toBe(2);
      expect(await readLastOpenedAt(baseDriver, "acc-1", "m-daily")).toBe(
        nextDay,
      );
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("records an opening date when an evicted text is fetched again on the same day", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mail-age-refetch-"));
    const path = join(directory, "mailbox.sqlite");
    const baseDriver = createNodeSqliteDriver(path);
    let writeCalls = 0;
    const driver: SqliteDriver = {
      read: (work) => baseDriver.read(work),
      write: (work) => {
        writeCalls += 1;
        return baseDriver.write(work);
      },
      close: () => baseDriver.close(),
    };
    const store = await createSqliteMailStore(driver);
    try {
      await seedMessages(store, "acc-1", [
        {
          id: "m-refetch",
          conversationId: "c-refetch",
          receivedAtMs: Date.UTC(2024, 0, 1),
          body: "old text",
        },
      ]);
      writeCalls = 0;

      // Open the old mail today; its stamp is recorded and cached.
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-refetch" },
        { after: null, pageSize: 10 },
        { nowMs: NOW },
      );
      await baseDriver.write(async () => {});
      expect(writeCalls).toBe(1);
      expect(await readLastOpenedAt(baseDriver, "acc-1", "m-refetch")).toBe(
        NOW,
      );

      // A clean-up that removes nothing keeps the cache intact.
      const noop = await store.evictExpiredContent({ nowMs: NOW });
      expect(noop.evictedBodies).toBe(0);
      const writesAfterNoop = writeCalls;
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-refetch" },
        { after: null, pageSize: 10 },
        { nowMs: NOW + 60_000 },
      );
      await baseDriver.write(async () => {});
      expect(writeCalls).toBe(writesAfterNoop);

      // Once clean-up actually removes the text, the cache is cleared.
      const evicted = await store.evictExpiredContent({
        nowMs: NOW + 8 * ONE_DAY_MS,
      });
      expect(evicted.evictedBodies).toBe(1);
      expect(await storedBodyIds(baseDriver, "acc-1")).toEqual([]);

      // Fetching the text again on the same day and opening it records its opening date.
      await store.applyHydration({
        session: { accountId: "acc-1", generation: "g1" },
        requestId: "refetch-m",
        changes: [],
        bodies: [
          {
            key: { accountId: "acc-1", messageId: "m-refetch" },
            version: "1",
            html: "<p>old text</p>",
            text: "old text",
          },
        ],
      });
      expect(
        await readLastOpenedAt(baseDriver, "acc-1", "m-refetch"),
      ).toBeNull();

      const reopenedAt = NOW + 2 * 60_000;
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-refetch" },
        { after: null, pageSize: 10 },
        { nowMs: reopenedAt },
      );
      await baseDriver.write(async () => {});
      expect(await readLastOpenedAt(baseDriver, "acc-1", "m-refetch")).toBe(
        reopenedAt,
      );
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rewrites an opening date in the future to the present so it no longer protects a text after 7 days", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    try {
      await seedMessages(store, "acc-1", [
        {
          id: "m-future-stamp",
          conversationId: "c-future-stamp",
          receivedAtMs: Date.UTC(2024, 0, 1),
          body: "opened while clock was ahead",
        },
      ]);

      // User opens the mail while the device clock is one year ahead.
      const futureNow = Date.UTC(2027, 11, 25, 12, 0, 0);
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-future-stamp" },
        { after: null, pageSize: 10 },
        { nowMs: futureNow },
      );
      await driver.write(async () => {});
      expect(await readLastOpenedAt(driver, "acc-1", "m-future-stamp")).toBe(
        futureNow,
      );

      // Clock is corrected to NOW: cleanup rewrites the future stamp to NOW and keeps it for 7 days.
      const day0 = await store.evictExpiredContent({ nowMs: NOW });
      expect(day0.evictedBodies).toBe(0);
      expect(await readLastOpenedAt(driver, "acc-1", "m-future-stamp")).toBe(
        NOW,
      );
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-future-stamp"]);

      // Still kept at exactly 7 days.
      const day7 = await store.evictExpiredContent({
        nowMs: NOW + 7 * ONE_DAY_MS,
      });
      expect(day7.evictedBodies).toBe(0);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-future-stamp"]);

      // After 7 days, the rewritten stamp no longer protects the text.
      const after7 = await store.evictExpiredContent({
        nowMs: NOW + 7 * ONE_DAY_MS + 1,
      });
      expect(after7.evictedBodies).toBe(1);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("rewrites only opening dates after clockNowMs when nowMs is clamped earlier", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    try {
      await seedMessages(store, "acc-1", [
        {
          id: "m-opened-today",
          conversationId: "c-opened-today",
          receivedAtMs: Date.UTC(2024, 0, 1),
          body: "opened today",
        },
        {
          id: "m-opened-future",
          conversationId: "c-opened-future",
          receivedAtMs: Date.UTC(2024, 0, 2),
          body: "opened with ahead clock",
        },
      ]);

      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-opened-today" },
        { after: null, pageSize: 10 },
        { nowMs: NOW },
      );
      await store.readConversation(
        { accountId: "acc-1", conversationId: "c-opened-future" },
        { after: null, pageSize: 10 },
        { nowMs: NOW + 30 * ONE_DAY_MS },
      );
      await driver.write(async () => {});

      const clampedNow = NOW - 23 * ONE_DAY_MS;
      const result = await store.evictExpiredContent({
        nowMs: clampedNow,
        clockNowMs: NOW,
      });
      expect(result.evictedBodies).toBe(0);
      expect(await readLastOpenedAt(driver, "acc-1", "m-opened-today")).toBe(
        NOW,
      );
      expect(await readLastOpenedAt(driver, "acc-1", "m-opened-future")).toBe(
        NOW,
      );
    } finally {
      await store.close();
    }
  });

  it("reads the newest synced message timestamp using the received_at index", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    try {
      expect(await store.readNewestMessageAtMs()).toBeNull();

      const plan = await driver.read((tx) =>
        tx.query(
          "EXPLAIN QUERY PLAN SELECT MAX(received_at_ms) AS newest FROM messages WHERE deleted = 0",
        ),
      );
      expect(plan.map((row) => String(row.detail)).join(" ")).toContain(
        "messages_received_at",
      );

      await seedMessages(store, "acc-1", [
        { id: "m-1", receivedAtMs: Date.UTC(2025, 0, 1), body: "one" },
      ]);
      await seedMessages(store, "acc-2", [
        { id: "m-2", receivedAtMs: Date.UTC(2026, 6, 1), body: "two" },
      ]);
      expect(await store.readNewestMessageAtMs()).toBe(Date.UTC(2026, 6, 1));

      // Deleted messages are ignored.
      await store.applySyncPage({
        ownerId: "owner",
        page: {
          session: { accountId: "acc-2", generation: "g1" },
          requestId: "del-m2",
          from: { streamId: "primary", generation: "g1", checkpoint: "1" },
          to: { streamId: "primary", generation: "g1", checkpoint: "2" },
          changes: [
            {
              kind: "message_deleted",
              key: { accountId: "acc-2", messageId: "m-2" },
              evidence: "deleted",
            },
          ],
          requiredHydration: [],
          roundComplete: true,
        },
      });
      expect(await store.readNewestMessageAtMs()).toBe(Date.UTC(2025, 0, 1));
    } finally {
      await store.close();
    }
  });

  it("ignores messages dated after notAfterMs when reading the newest timestamp", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    try {
      const plan = await driver.read((tx) =>
        tx.query(
          "EXPLAIN QUERY PLAN SELECT MAX(received_at_ms) AS newest FROM messages WHERE deleted = 0 AND received_at_ms <= ?",
          [NOW],
        ),
      );
      expect(plan.map((row) => String(row.detail)).join(" ")).toContain(
        "messages_received_at",
      );

      const past = Date.UTC(2026, 5, 1);
      const future = Date.UTC(2037, 0, 1);
      await seedMessages(store, "acc-1", [
        { id: "m-past", receivedAtMs: past, body: "past" },
        { id: "m-now", receivedAtMs: NOW, body: "now" },
        { id: "m-future", receivedAtMs: future, body: "future" },
      ]);

      expect(await store.readNewestMessageAtMs({ notAfterMs: NOW })).toBe(NOW);
      expect(await store.readNewestMessageAtMs({ notAfterMs: NOW - 1 })).toBe(
        past,
      );
      expect(
        await store.readNewestMessageAtMs({
          notAfterMs: Date.UTC(2020, 0, 1),
        }),
      ).toBeNull();
    } finally {
      await store.close();
    }
  });

  it("still finds an old mail with a stored text by a word from its body after a header change", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver);
    try {
      await seedMessages(store, "acc-1", [
        {
          id: "m-old-stored",
          conversationId: "c-old-stored",
          receivedAtMs: Date.UTC(2024, 5, 1),
          subject: "Original archive subject",
          body: "platypus stored paragraph",
        },
        {
          id: "m-old-empty",
          conversationId: "c-old-empty",
          receivedAtMs: Date.UTC(2024, 5, 2),
          subject: "Bare archive subject",
          body: "evicted body word",
        },
      ]);
      // Evict both bodies, then hydrate only m-old-stored so it keeps a stored text
      // without being marked as recently opened.
      expect(
        (await store.evictExpiredContent({ nowMs: NOW })).evictedBodies,
      ).toBe(2);
      await store.applyHydration({
        session: { accountId: "acc-1", generation: "g1" },
        requestId: "keep-old-stored",
        changes: [],
        bodies: [
          {
            key: { accountId: "acc-1", messageId: "m-old-stored" },
            version: "1",
            html: "<p>platypus stored paragraph</p>",
            text: "platypus stored paragraph",
          },
        ],
      });
      while ((await store.indexSearchBacklog()).remaining) {
        // wait for index completion
      }
      expect(await searchIds(store, "platypus")).toEqual(["c-old-stored"]);

      // A sync page brings a header change plus body for both old mails under contentRetention.
      await store.applySyncPage({
        ownerId: "owner",
        contentRetention: { nowMs: NOW },
        page: {
          session: { accountId: "acc-1", generation: "g1" },
          requestId: "header-update",
          from: { streamId: "primary", generation: "g1", checkpoint: "1" },
          to: { streamId: "primary", generation: "g1", checkpoint: "2" },
          changes: [
            {
              kind: "message_patch",
              key: { accountId: "acc-1", messageId: "m-old-stored" },
              reference: {
                provider: "google",
                messageId: "m-old-stored",
                conversationId: "c-old-stored",
                version: "2",
              },
              fields: {
                subject: "Renamed archive subject",
                receivedAtMs: Date.UTC(2024, 5, 1),
              },
            },
            {
              kind: "message_patch",
              key: { accountId: "acc-1", messageId: "m-old-empty" },
              reference: {
                provider: "google",
                messageId: "m-old-empty",
                conversationId: "c-old-empty",
                version: "2",
              },
              fields: {
                subject: "Updated bare subject",
                receivedAtMs: Date.UTC(2024, 5, 2),
              },
            },
          ],
          requiredHydration: [],
          roundComplete: true,
        },
        bodies: [
          {
            key: { accountId: "acc-1", messageId: "m-old-stored" },
            version: "2",
            html: "<p>skipped newer body</p>",
            text: "skipped newer body",
          },
          {
            key: { accountId: "acc-1", messageId: "m-old-empty" },
            version: "2",
            html: "<p>skipped empty body</p>",
            text: "skipped empty body",
          },
        ],
      });

      // Immediately searchable by updated subject, and by stored body word once the backlog rebuilds.
      expect(await searchIds(store, "Renamed")).toEqual(["c-old-stored"]);
      expect(await searchIds(store, "Updated")).toEqual(["c-old-empty"]);

      while ((await store.indexSearchBacklog()).remaining) {
        // rebuild FTS row from stored text
      }
      expect(await searchIds(store, "platypus")).toEqual(["c-old-stored"]);
      expect(await searchIds(store, "Renamed")).toEqual(["c-old-stored"]);
      expect(await searchIds(store, "Original")).toEqual([]);
      expect(await searchIds(store, "Updated")).toEqual(["c-old-empty"]);
      expect(await searchIds(store, "skipped")).toEqual([]);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-old-stored"]);
    } finally {
      await store.close();
    }
  });
});

type SeedMessage = {
  id: string;
  conversationId?: string;
  receivedAtMs: number;
  subject?: string;
  preview?: string;
  from?: string;
  to?: string[];
  labelIds?: string[];
  roles?: Array<"inbox" | "sent" | "draft" | "trash" | "spam">;
  attachments?: Array<{
    attachmentId: string;
    filename: string;
    mimeType: string;
    size: number;
    inline: boolean;
  }>;
  body: string;
};

async function seedMessages(
  store: Awaited<ReturnType<typeof createSqliteMailStore>>,
  accountId: string,
  messages: SeedMessage[],
) {
  await store.ensureAccount({
    accountId,
    provider: "google",
    generation: "g1",
  });
  const changes: ProviderChange[] = messages.map((message) => ({
    kind: "message_patch",
    key: { accountId, messageId: message.id },
    reference: {
      provider: "google",
      messageId: message.id,
      conversationId: message.conversationId ?? `c-${message.id}`,
      version: "1",
    },
    fields: {
      subject: message.subject ?? `Subject ${message.id}`,
      preview: message.preview ?? `Preview ${message.id}`,
      from: message.from ?? "ada@example.com",
      to: message.to ?? ["me@example.com"],
      cc: [],
      receivedAtMs: message.receivedAtMs,
      read: false,
      starred: false,
      folderId: "inbox",
      labelIds: message.labelIds ?? ["INBOX"],
      categoryIds: [],
      roles: message.roles ?? ["inbox"],
      hasAttachments: false,
    },
  }));
  await store.applySyncPage({
    ownerId: "owner",
    page: {
      session: { accountId, generation: "g1" },
      requestId: `seed-${accountId}`,
      from: { streamId: "primary", generation: "g1", checkpoint: null },
      to: { streamId: "primary", generation: "g1", checkpoint: "1" },
      changes,
      requiredHydration: [],
      roundComplete: true,
    },
    bodies: messages.map((message) => ({
      key: { accountId, messageId: message.id },
      version: "1",
      html: `<p>${message.body}</p>`,
      text: message.body,
      ...(message.attachments ? { attachments: message.attachments } : {}),
    })),
  });
}

async function readLastOpenedAt(
  driver: SqliteDriver,
  accountId: string,
  messageId: string,
): Promise<number | null> {
  const rows = await driver.read((tx) =>
    tx.query(
      "SELECT last_opened_at_ms FROM message_content WHERE account_id = ? AND message_id = ?",
      [accountId, messageId],
    ),
  );
  return rows[0]?.last_opened_at_ms == null
    ? null
    : Number(rows[0].last_opened_at_ms);
}

async function storedBodyIds(driver: SqliteDriver, accountId: string) {
  const rows = await driver.read((tx) =>
    tx.query(
      "SELECT message_id FROM message_content WHERE account_id = ? ORDER BY message_id",
      [accountId],
    ),
  );
  return rows.map((row) => String(row.message_id));
}

async function searchIds(
  store: Awaited<ReturnType<typeof createSqliteMailStore>>,
  value: string,
) {
  const result = await store.readMailboxView({
    accountIds: ["acc-1"],
    predicate: { kind: "text", field: "any", value, match: "term" },
    order: "newest_first",
    pageSize: 25,
    after: null,
  });
  return result.view.conversations.map((c) => c.key.conversationId);
}
