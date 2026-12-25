import { describe, expect, it, vi } from "vitest";
import {
  createHostRuntime,
  createMailEngine,
} from "@inboxzero/mail-core/engine";
import type { MailboxSource } from "@inboxzero/mail-core/ports/mailbox-source";
import { ONE_DAY_MS } from "@inboxzero/mail-core/retention";
import type { ProviderChange } from "@inboxzero/mail-core/sync";
import type { SqliteDriver } from "./driver";
import { createNodeSqliteDriver, nodeBodyCodec } from "./node-sqlite";
import { createSqliteMailStore } from "./store";

const BASE_NOW = Date.UTC(2026, 11, 25, 12, 0, 0);

describe("engine expired content scheduling", () => {
  it("never evicts before new mail is synced, runs once after start, skips an immediate repeat, and runs again the next day", async () => {
    let nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      { id: "m-old", receivedAtMs: Date.UTC(2024, 0, 1), body: "old" },
      {
        id: "m-almost-old",
        receivedAtMs: Date.UTC(2025, 11, 25, 18, 0, 0),
        body: "almost old",
      },
    ]);
    let syncReady = false;
    const evictSpy = vi.spyOn(store, "evictExpiredContent");
    const engine = createMailEngine({
      store,
      source: syncSource({
        onReadChanges: async ({ position, requestId, session }) => {
          if (!syncReady) {
            return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
          }
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: position,
              changes: [],
              requiredHydration: [],
              roundComplete: true,
            },
          };
        },
      }),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });

    try {
      // Sync is paused: eviction must not run yet.
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).not.toHaveBeenCalled();
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-almost-old",
        "m-old",
      ]);

      // Once sync completes, idle eviction runs once and removes m-old.
      syncReady = true;
      await engine.requestSync(["acc-1"]);
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-almost-old"]);

      // A second run right after does nothing.
      nowMs += 60_000;
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(1);

      // The next day it runs again and removes m-almost-old (now > 12 months).
      nowMs += ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(2);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("removes 5,000 old texts in batches with a sync page let in between", async () => {
    const nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    const oldMessages = Array.from({ length: 5000 }, (_, index) => ({
      id: `m-old-${String(index).padStart(4, "0")}`,
      receivedAtMs: Date.UTC(2024, 0, 1) + index * 1000,
      body: `old body ${index}`,
    }));
    const freshMessages = Array.from({ length: 10 }, (_, index) => ({
      id: `m-new-${String(index).padStart(2, "0")}`,
      receivedAtMs: nowMs - index * 1000,
      body: `fresh body ${index}`,
    }));
    await seedSyncedMessages(store, "acc-1", [
      ...oldMessages,
      ...freshMessages,
    ]);

    const events: string[] = [];
    let syncCount = 0;
    let evictCalls = 0;
    let engineRef: ReturnType<typeof createMailEngine> | null = null;
    const originalEvict = store.evictExpiredContent.bind(store);
    const wrappedStore = {
      ...store,
      async evictExpiredContent(
        input: Parameters<typeof store.evictExpiredContent>[0],
      ) {
        evictCalls += 1;
        events.push(`evict-${evictCalls}`);
        const result = await originalEvict(input);
        if (evictCalls === 2) {
          await engineRef?.requestSync(["acc-1"]);
        }
        return result;
      },
    };

    const engine = createMailEngine({
      store: wrappedStore,
      source: syncSource({
        onReadChanges: async ({ position, requestId, session }) => {
          syncCount += 1;
          events.push(`sync-${syncCount}`);
          const arrived =
            syncCount === 2
              ? [
                  messagePatch("acc-1", {
                    id: "m-arrived",
                    receivedAtMs: nowMs,
                    body: "brand new mail",
                  }),
                ]
              : [];
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: { ...position, checkpoint: `cp-${syncCount}` },
              changes: arrived,
              requiredHydration: [],
              bodies: arrived.map((patch) => ({
                key: patch.key,
                version: "1",
                html: "<p>brand new mail</p>",
                text: "brand new mail",
              })),
              roundComplete: true,
            },
          };
        },
      }),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });
    engineRef = engine;

    try {
      for (let run = 0; run < 25; run += 1) {
        await engine.runUntil(nowMs + 2000);
        if ((await storedBodyCount(driver, "acc-1")) === 11) break;
      }

      expect(evictCalls).toBe(50);
      expect(await storedBodyCount(driver, "acc-1")).toBe(11);
      expect(await storedBodyIds(driver, "acc-1")).toContain("m-arrived");
      expect(events[0]).toBe("sync-1");
      const firstEvictIndex = events.indexOf("evict-1");
      const secondSyncIndex = events.indexOf("sync-2");
      const lastEvictIndex = events.indexOf("evict-50");
      expect(firstEvictIndex).toBeGreaterThan(0);
      expect(secondSyncIndex).toBeGreaterThan(firstEvictIndex);
      expect(secondSyncIndex).toBeLessThan(lastEvictIndex);

      // Next run right after does nothing.
      await engine.runUntil(nowMs + 2000);
      expect(evictCalls).toBe(50);
    } finally {
      await engine.close();
    }
  });

  it("resumes where it stopped after an abort following batch 3", async () => {
    const nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    const messages = Array.from({ length: 600 }, (_, index) => ({
      id: `m-${String(index).padStart(3, "0")}`,
      receivedAtMs: Date.UTC(2024, 0, 1) + index * 1000,
      body: `body ${index}`,
    }));
    await seedSyncedMessages(store, "acc-1", messages);

    const abort = new AbortController();
    let batchesBeforeStop = 0;
    const originalEvict = store.evictExpiredContent.bind(store);
    const first = createMailEngine({
      store: {
        ...store,
        async close() {},
        async evictExpiredContent(input) {
          const result = await originalEvict(input);
          batchesBeforeStop += 1;
          if (batchesBeforeStop === 3) abort.abort();
          return result;
        },
      },
      source: syncSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });

    await first.runUntil(nowMs + 10_000, abort.signal);
    await first.close();

    expect(batchesBeforeStop).toBe(3);
    expect(await storedBodyCount(driver, "acc-1")).toBe(300);
    expect(await storedBodyIds(driver, "acc-1")).not.toContain("m-299");
    expect(await storedBodyIds(driver, "acc-1")).toContain("m-300");

    const second = createMailEngine({
      store,
      source: syncSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });
    try {
      await second.runUntil(nowMs + 10_000);
      expect(await storedBodyCount(driver, "acc-1")).toBe(0);
    } finally {
      await second.close();
    }
  });

  it("reloads an evicted mail on open, keeps it 7 days, and protects a mail left open on screen", async () => {
    let nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      {
        id: "m-reopen",
        conversationId: "c-reopen",
        receivedAtMs: Date.UTC(2024, 0, 1),
        body: "reopenable body",
      },
      {
        id: "m-open",
        conversationId: "c-open",
        receivedAtMs: Date.UTC(2024, 0, 2),
        body: "kept open on screen",
      },
    ]);

    const hydrate = vi.fn(async ({ keys }) => ({
      status: "ok" as const,
      value: {
        changes: [],
        bodies: keys.map((key: { accountId: string; messageId: string }) => ({
          key,
          version: "1",
          html: "<p>reloaded old body</p>",
          text: "reloaded old body",
        })),
        unresolved: [],
      },
    }));

    const engine = createMailEngine({
      store,
      source: syncSource({ hydrate }),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });

    try {
      const openHandle = engine.observeConversation(
        { accountId: "acc-1", conversationId: "c-open" },
        { after: null, pageSize: 10 },
      );
      await waitForReady(openHandle);

      // Initial eviction removes m-reopen, keeps m-open.
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-open"]);

      // Opening m-reopen loads its text again and stamps last_opened_at_ms.
      const reopenHandle = engine.observeConversation(
        { accountId: "acc-1", conversationId: "c-reopen" },
        { after: null, pageSize: 10 },
      );
      await waitForReady(reopenHandle);
      expect(reopenHandle.getSnapshot().data?.messages[0]?.content).toEqual({
        status: "not_requested",
      });

      await engine.ensureMessageContent({
        accountId: "acc-1",
        messageId: "m-reopen",
      });
      await engine.runUntil(nowMs + 2000);
      expect(hydrate).toHaveBeenCalledOnce();
      expect(
        reopenHandle.getSnapshot().data?.messages[0]?.content,
      ).toMatchObject({
        status: "available",
        html: "<p>reloaded old body</p>",
      });
      reopenHandle.close();

      // Days 1..7: m-reopen stays, and m-open stays too.
      for (let day = 1; day <= 7; day += 1) {
        nowMs = BASE_NOW + day * ONE_DAY_MS;
        await engine.runUntil(nowMs + 2000);
        expect(await storedBodyIds(driver, "acc-1")).toEqual([
          "m-open",
          "m-reopen",
        ]);
      }

      // Day 8: m-reopen is evicted, while m-open is STILL open on screen so it stays.
      nowMs = BASE_NOW + 8 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-open"]);

      // Closing m-open lets the next daily run evict it.
      openHandle.close();
      nowMs = BASE_NOW + 9 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("logs a maintenance failure without mail data, keeps syncing, and retries the next day", async () => {
    let nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      {
        id: "m-secret",
        conversationId: "c-secret",
        receivedAtMs: Date.UTC(2024, 0, 1),
        subject: "Secret merger",
        from: "ceo@secret.example",
        body: "confidential-body-string",
      },
    ]);

    const logged: Array<{
      task: string;
      name: string;
      code?: string;
    }> = [];
    const originalEvict = store.evictExpiredContent.bind(store);
    let failNext = true;
    const evictSpy = vi.fn(
      async (input: Parameters<typeof store.evictExpiredContent>[0]) => {
        if (failNext) {
          failNext = false;
          throw Object.assign(
            new Error("SQLITE_BUSY on Secret merger ceo@secret.example"),
            { code: "SQLITE_BUSY" },
          );
        }
        return originalEvict(input);
      },
    );

    let syncReads = 0;
    const engine = createMailEngine({
      store: { ...store, evictExpiredContent: evictSpy },
      source: syncSource({
        onReadChanges: async ({ position, requestId, session }) => {
          syncReads += 1;
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: { ...position, checkpoint: `cp-${syncReads}` },
              changes: [],
              requiredHydration: [],
              roundComplete: true,
            },
          };
        },
      }),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
      onMaintenanceError: (info) => logged.push(info),
    });

    try {
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(logged).toEqual([
        { task: "evict_expired_content", name: "Error", code: "SQLITE_BUSY" },
      ]);
      const serialized = JSON.stringify(logged);
      expect(serialized).not.toContain("Secret");
      expect(serialized).not.toContain("ceo@secret.example");
      expect(serialized).not.toContain("confidential");
      expect(serialized).not.toContain("acc-1");
      expect(serialized).not.toContain("m-secret");

      // Sync still works right after the failure, and eviction is not retried today.
      nowMs += 60 * 60 * 1000;
      await engine.requestSync(["acc-1"]);
      await engine.runUntil(nowMs + 2000);
      expect(syncReads).toBe(2);
      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-secret"]);

      // Retries the next day and succeeds.
      nowMs = BASE_NOW + ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(2);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("removes nothing new when the engine clock jumps backward", async () => {
    let nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      { id: "m-old", receivedAtMs: Date.UTC(2024, 0, 1), body: "old" },
      { id: "m-kept", receivedAtMs: Date.UTC(2026, 2, 1), body: "kept" },
    ]);

    const engine = createMailEngine({
      store,
      source: syncSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });
    try {
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-kept"]);

      // Jump clock back by 30 days: nothing new is removed.
      nowMs -= 30 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-kept"]);
    } finally {
      await engine.close();
    }
  });
});

type SeedMessage = {
  id: string;
  conversationId?: string;
  receivedAtMs: number;
  subject?: string;
  from?: string;
  body: string;
};

async function seedSyncedMessages(
  store: Awaited<ReturnType<typeof createSqliteMailStore>>,
  accountId: string,
  messages: SeedMessage[],
) {
  await store.ensureAccount({
    accountId,
    provider: "google",
    generation: "g1",
  });
  let checkpoint: string | null = null;
  for (let offset = 0; offset < messages.length; offset += 500) {
    const slice = messages.slice(offset, offset + 500);
    const nextCheckpoint = `seed-${offset + slice.length}`;
    await store.applySyncPage({
      ownerId: "seed",
      page: {
        session: { accountId, generation: "g1" },
        requestId: nextCheckpoint,
        from: { streamId: "primary", generation: "g1", checkpoint },
        to: {
          streamId: "primary",
          generation: "g1",
          checkpoint: nextCheckpoint,
        },
        changes: slice.map((message) => messagePatch(accountId, message)),
        requiredHydration: [],
        roundComplete: offset + slice.length >= messages.length,
      },
      bodies: slice.map((message) => ({
        key: { accountId, messageId: message.id },
        version: "1",
        html: `<p>${message.body}</p>`,
        text: message.body,
      })),
    });
    checkpoint = nextCheckpoint;
  }
}

function messagePatch(
  accountId: string,
  message: SeedMessage,
): Extract<ProviderChange, { kind: "message_patch" }> {
  return {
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
      preview: `Preview ${message.id}`,
      from: message.from ?? "ada@example.com",
      to: ["me@example.com"],
      cc: [],
      receivedAtMs: message.receivedAtMs,
      read: false,
      starred: false,
      folderId: "inbox",
      labelIds: ["INBOX"],
      categoryIds: [],
      roles: ["inbox"],
      hasAttachments: false,
    },
  };
}

function syncSource(options?: {
  onReadChanges?: MailboxSource["readChanges"];
  hydrate?: MailboxSource["hydrate"];
}): MailboxSource {
  return {
    async describe() {
      return {
        status: "ok",
        value: {
          strategy: "account_history",
          supportedChanges: ["archive"],
          maxPageSize: 50,
          maxHydrationBatch: 20,
        },
      };
    },
    async discoverScopes() {
      return {
        status: "ok",
        value: {
          scopes: [{ id: "primary", kind: "account", folderId: null }],
          nextPage: null,
        },
      };
    },
    async beginBootstrap() {
      return {
        status: "ok",
        value: {
          bootstrapId: "boot",
          enumerationToken: "p1",
          catchUpFrom: null,
        },
      };
    },
    async enumerate() {
      return {
        status: "ok",
        value: {
          bootstrapId: "boot",
          scopeId: "primary",
          changes: [],
          requiredHydration: [],
          bodies: [],
          nextPage: null,
          catchUpFrom: {
            streamId: "primary",
            generation: "g1",
            checkpoint: "boot-done",
          },
        },
      };
    },
    async readChanges(request) {
      if (options?.onReadChanges) return options.onReadChanges(request);
      return {
        status: "page",
        page: {
          session: request.session,
          requestId: request.requestId,
          from: request.position,
          to: request.position,
          changes: [],
          requiredHydration: [],
          roundComplete: true,
        },
      };
    },
    async hydrate(request) {
      if (options?.hydrate) return options.hydrate(request);
      return {
        status: "ok",
        value: { changes: [], bodies: [], unresolved: [] },
      };
    },
    async readConversationMembership() {
      return { status: "ok", value: { status: "unsupported" } };
    },
    async search() {
      return { status: "unsupported" };
    },
    async readAttachment() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
  };
}

function idleExecutor() {
  return {
    async execute() {
      return { status: "uncertain" as const, receiptId: null };
    },
    async inspect() {
      return { status: "uncertain" as const, receiptId: null };
    },
  };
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

async function storedBodyCount(driver: SqliteDriver, accountId: string) {
  const rows = await driver.read((tx) =>
    tx.query("SELECT COUNT(*) AS n FROM message_content WHERE account_id = ?", [
      accountId,
    ]),
  );
  return Number(rows[0]?.n ?? 0);
}

async function waitForReady(handle: { getSnapshot: () => { status: string } }) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (handle.getSnapshot().status === "ready") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
