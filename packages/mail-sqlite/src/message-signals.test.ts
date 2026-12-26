import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { MailStore } from "@inboxzero/mail-core/ports/mail-store";
import type { SyncPage } from "@inboxzero/mail-core/sync";
import { migrateMailbox } from "./migrations";
import { createNodeSqliteDriver } from "./node-sqlite";
import { createSqliteMailStore } from "./store";

const key = { accountId: "acc-1", messageId: "m1" };

describe("message signals in the local store", () => {
  it("keeps what the provider said about a message and reads it back", async () => {
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await storeMessage(store, {
      signals: {
        automatic: false,
        deliveryFailed: true,
        messageId: "<a@example.com>",
        inReplyTo: "<b@example.com>",
      },
    });
    expect(await readSignals(store)).toEqual({
      automatic: false,
      deliveryFailed: true,
      messageId: "<a@example.com>",
      inReplyTo: "<b@example.com>",
    });
    await store.close();
  });

  it("says nothing is known for a message stored without signals", async () => {
    const store = await createSqliteMailStore(createNodeSqliteDriver());
    await storeMessage(store, {});
    expect(await readSignals(store)).toBeUndefined();
    await store.close();
  });

  it("upgrades an existing store: old messages stay readable and not known", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signals-"));
    try {
      const path = join(dir, "mail.db");
      const first = await createSqliteMailStore(createNodeSqliteDriver(path));
      await storeMessage(first, { signals: { automatic: true } });
      await first.close();

      const db = new DatabaseSync(path);
      try {
        db.exec(`
          ALTER TABLE message_content DROP COLUMN signals_json;
          DELETE FROM schema_migrations WHERE id = 16;
        `);
      } finally {
        db.close();
      }

      const driver = createNodeSqliteDriver(path);
      const reopened = await createSqliteMailStore(driver);
      expect(await readSignals(reopened)).toBeUndefined();
      expect(
        await driver.read((tx) =>
          tx.query("SELECT name FROM schema_migrations WHERE id = 16"),
        ),
      ).toEqual([{ name: "0016-message-content-signals" }]);
      await reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs again over a store that already has the column", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signals-"));
    try {
      const path = join(dir, "mail.db");
      const first = await createSqliteMailStore(createNodeSqliteDriver(path));
      await storeMessage(first, { signals: { automatic: true } });
      await first.close();
      const db = new DatabaseSync(path);
      try {
        db.exec("DELETE FROM schema_migrations WHERE id = 16");
      } finally {
        db.close();
      }

      const reopened = await createSqliteMailStore(
        createNodeSqliteDriver(path),
      );
      expect(await readSignals(reopened)).toEqual({ automatic: true });
      await reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops on any other error instead of swallowing it", async () => {
    const driver = createNodeSqliteDriver();
    await expect(
      driver.write((tx) =>
        migrateMailbox(
          {
            exec: (sql) =>
              sql.includes("ADD COLUMN signals_json")
                ? Promise.reject(new Error("disk I/O error"))
                : tx.exec(sql),
            execute: (sql, bindings) => tx.execute(sql, bindings),
            query: (sql, bindings) => tx.query(sql, bindings),
          },
          "ignored",
        ),
      ),
    ).rejects.toThrow("disk I/O error");
    await driver.close();
  });
});

async function storeMessage(
  store: MailStore,
  body: { signals?: Record<string, unknown> },
) {
  await store.ensureAccount({
    accountId: "acc-1",
    provider: "google",
    generation: "g1",
  });
  const page = {
    session: { accountId: "acc-1", generation: "g1" },
    requestId: "page",
    from: { streamId: "primary", generation: "g1", checkpoint: null },
    to: { streamId: "primary", generation: "g1", checkpoint: "1" },
    changes: [
      {
        kind: "message_patch",
        key,
        reference: {
          provider: "google",
          messageId: "m1",
          conversationId: "c1",
          version: "1",
        },
        fields: {
          subject: "Hello",
          preview: "Hello",
          from: "ada@example.com",
          to: ["me@example.com"],
          cc: [],
          receivedAtMs: 1000,
          read: false,
          starred: false,
          folderId: "inbox",
          inboxSection: null,
          labelIds: ["INBOX"],
          categoryIds: [],
          roles: ["inbox"],
          hasAttachments: false,
        },
      },
    ],
    requiredHydration: [],
    bodies: [{ key, version: "1", html: "<p>Hi</p>", text: null, ...body }],
    roundComplete: true,
  } as SyncPage;
  await store.applySyncPage({ ownerId: "owner", page });
}

async function readSignals(store: MailStore) {
  const { view } = await store.readConversation(
    { accountId: "acc-1", conversationId: "c1" },
    { after: null, pageSize: 10 },
  );
  const content = view.messages[0]?.content;
  return content?.status === "available" ? content.signals : undefined;
}
