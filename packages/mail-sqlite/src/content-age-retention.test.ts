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
      expect(result).toEqual({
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
    expect(first).toEqual({
      evictedBodies: 100,
      remaining: true,
      accountIds: ["acc-1"],
    });
    expect(await storedBodyIds(driver, "acc-1")).toHaveLength(150);
    expect(await storedBodyIds(driver, "acc-1")).not.toContain("m-000");
    expect(await storedBodyIds(driver, "acc-1")).not.toContain("m-099");
    expect(await storedBodyIds(driver, "acc-1")).toContain("m-100");

    const second = await store.evictExpiredContent({ nowMs: NOW });
    expect(second).toEqual({
      evictedBodies: 100,
      remaining: true,
      accountIds: ["acc-1"],
    });

    const third = await store.evictExpiredContent({ nowMs: NOW });
    expect(third).toEqual({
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
    expect(result).toEqual({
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
    });
    expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-mid"]);
    await store.close();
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
    })),
  });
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
