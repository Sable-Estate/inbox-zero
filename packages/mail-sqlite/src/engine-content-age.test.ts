import { describe, expect, it, vi } from "vitest";
import {
  createHostRuntime,
  createMailEngine,
} from "@inboxzero/mail-core/engine";
import type { MailboxSource } from "@inboxzero/mail-core/ports/mailbox-source";
import {
  ONE_DAY_MS,
  messageContentRetentionCutoffMs,
} from "@inboxzero/mail-core/retention";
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
      { id: "m-fresh", receivedAtMs: BASE_NOW, body: "fresh" },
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
        "m-fresh",
        "m-old",
      ]);

      // Once sync completes, idle eviction runs once and removes m-old.
      syncReady = true;
      await engine.requestSync(["acc-1"]);
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-almost-old",
        "m-fresh",
      ]);

      // A second run right after does nothing.
      nowMs += 60_000;
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(1);

      // The next day it runs again and removes m-almost-old (now > 12 months).
      nowMs += ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(2);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-fresh"]);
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
  }, 20_000);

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
    await seedSyncedMessages(store, "acc-1", [
      ...messages,
      { id: "m-fresh", receivedAtMs: nowMs, body: "fresh" },
    ]);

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
    expect(await storedBodyCount(driver, "acc-1")).toBe(301);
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
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-fresh"]);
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
      {
        id: "m-fresh",
        conversationId: "c-fresh",
        receivedAtMs: BASE_NOW,
        body: "current mail",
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

    let latestFreshAt = BASE_NOW;
    const engine = createMailEngine({
      store,
      source: syncSource({
        hydrate,
        onReadChanges: async ({ position, requestId, session }) => {
          if (nowMs <= latestFreshAt) {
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
          }
          latestFreshAt = nowMs;
          const fresh = {
            ...messagePatch("acc-1", {
              id: "m-fresh",
              conversationId: "c-fresh",
              receivedAtMs: nowMs,
              body: "current mail",
            }),
            reference: {
              provider: "google" as const,
              messageId: "m-fresh",
              conversationId: "c-fresh",
              version: String(nowMs),
            },
          };
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: { ...position, checkpoint: `cp-${nowMs}` },
              changes: [fresh],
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
      const openHandle = engine.observeConversation(
        { accountId: "acc-1", conversationId: "c-open" },
        { after: null, pageSize: 10 },
      );
      await waitForReady(openHandle);

      // Initial eviction removes m-reopen, keeps m-open.
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-fresh",
        "m-open",
      ]);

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
          "m-fresh",
          "m-open",
          "m-reopen",
        ]);
      }

      // Day 8: m-reopen is evicted, while m-open is STILL open on screen so it stays.
      nowMs = BASE_NOW + 8 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-fresh",
        "m-open",
      ]);

      // Closing m-open lets the next daily run evict it.
      openHandle.close();
      nowMs = BASE_NOW + 9 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-fresh"]);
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
      {
        id: "m-fresh",
        conversationId: "c-fresh",
        receivedAtMs: BASE_NOW,
        body: "fresh",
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
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-fresh",
        "m-secret",
      ]);

      // Retries the next day and succeeds.
      nowMs = BASE_NOW + ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).toHaveBeenCalledTimes(2);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-fresh"]);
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

  it("stores 0 old texts and queues none during first load of 200 mails over 5 years, while still loading on open and search", async () => {
    const nowMs = BASE_NOW;
    const cutoffMs = messageContentRetentionCutoffMs(nowMs);
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });

    // 200 mails spread across 5 years (1825 days), alternating inline bodies
    // and requiredHydration, plus 1 old draft.
    const fiveYearsMs = 5 * 365 * ONE_DAY_MS;
    const allMessages: Array<SeedMessage & { inlineBody: boolean }> =
      Array.from({ length: 200 }, (_, index) => {
        const receivedAtMs =
          nowMs - Math.floor((index * fiveYearsMs) / 200) - ONE_DAY_MS;
        return {
          id: `boot-${String(index).padStart(3, "0")}`,
          conversationId: `c-boot-${String(index).padStart(3, "0")}`,
          receivedAtMs,
          subject: `Archive report ${index}`,
          from: `sender-${index}@example.com`,
          body: `unique-body-token-${index}`,
          inlineBody: index % 2 === 0,
        };
      });
    const oldDraft: SeedMessage & { inlineBody: boolean } = {
      id: "boot-old-draft",
      conversationId: "c-boot-old-draft",
      receivedAtMs: nowMs - 3 * 365 * ONE_DAY_MS,
      subject: "Long standing draft",
      from: "me@example.com",
      body: "keep-draft-body",
      inlineBody: true,
      roles: ["draft"],
    };
    const pages: Array<Array<SeedMessage & { inlineBody: boolean }>> = [
      allMessages.slice(0, 50),
      allMessages.slice(50, 100),
      allMessages.slice(100, 150),
      [...allMessages.slice(150, 200), oldDraft],
    ];

    const oldIds = new Set(
      allMessages
        .filter((message) => message.receivedAtMs < cutoffMs)
        .map((message) => message.id),
    );
    const recentIds = new Set(
      allMessages
        .filter((message) => message.receivedAtMs >= cutoffMs)
        .map((message) => message.id),
    );
    expect(oldIds.size).toBeGreaterThan(100);
    expect(recentIds.size).toBeGreaterThan(20);

    const hydratedIds: string[] = [];
    let evictedDuringBootstrap = 0;
    const originalEvict = store.evictExpiredContent.bind(store);
    const wrappedStore = {
      ...store,
      async evictExpiredContent(
        input: Parameters<typeof store.evictExpiredContent>[0],
      ) {
        const result = await originalEvict(input);
        evictedDuringBootstrap += result.evictedBodies;
        return result;
      },
    };
    const oldSearchTarget = allMessages.find(
      (message) => message.receivedAtMs < cutoffMs && !message.inlineBody,
    )!;
    const oldOpenTarget = allMessages.find(
      (message) => message.receivedAtMs < cutoffMs && message.inlineBody,
    )!;

    const engine = createMailEngine({
      store: wrappedStore,
      source: {
        ...syncSource({
          hydrate: async ({ keys }) => {
            for (const key of keys) hydratedIds.push(key.messageId);
            return {
              status: "ok",
              value: {
                changes: [],
                bodies: keys.map((key) => {
                  const found = allMessages.find(
                    (message) => message.id === key.messageId,
                  );
                  return {
                    key,
                    version: "1",
                    html: `<p>${found?.body ?? "hydrated"}</p>`,
                    text: found?.body ?? "hydrated",
                  };
                }),
                unresolved: [],
              },
            };
          },
        }),
        async enumerate({ page }) {
          const pageIndex = Number(page);
          const slice = pages[pageIndex] ?? [];
          const nextPage =
            pageIndex + 1 < pages.length ? String(pageIndex + 1) : null;
          const base = {
            bootstrapId: "boot",
            scopeId: "primary",
            changes: slice.map((message) => messagePatch("acc-1", message)),
            bodies: slice
              .filter((message) => message.inlineBody)
              .map((message) => ({
                key: { accountId: "acc-1", messageId: message.id },
                version: "1",
                html: `<p>${message.body}</p>`,
                text: message.body,
              })),
            requiredHydration: slice
              .filter((message) => !message.inlineBody)
              .map((message) => ({
                accountId: "acc-1",
                messageId: message.id,
              })),
          };
          return {
            status: "ok" as const,
            value: nextPage
              ? { ...base, nextPage, catchUpFrom: null }
              : {
                  ...base,
                  nextPage: null,
                  catchUpFrom: {
                    streamId: "primary",
                    generation: "g1",
                    checkpoint: "boot-complete",
                  },
                },
          };
        },
        async beginBootstrap() {
          return {
            status: "ok",
            value: {
              bootstrapId: "boot",
              enumerationToken: "0",
              catchUpFrom: null,
            },
          };
        },
        async search() {
          return {
            status: "ok",
            value: {
              matches: [{ accountId: "acc-1", messageId: oldSearchTarget.id }],
              nextPage: null,
              semantics: "candidates_require_local_filter",
            },
          };
        },
      },
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });

    try {
      for (let run = 0; run < 10; run += 1) {
        await engine.runUntil(nowMs + 2000);
        const diagnostics = await engine.getDiagnostics("acc-1");
        if (
          diagnostics.coverage.some((item) => item.metadata === "complete") &&
          diagnostics.pendingJobs === 0
        ) {
          break;
        }
      }

      // All 200 inbox headers are stored and visible.
      const inbox = await store.readMailboxView({
        accountIds: ["acc-1"],
        predicate: { kind: "role", role: "inbox" },
        order: "newest_first",
        pageSize: 250,
        after: null,
      });
      expect(inbox.view.counts.matchingConversations).toBe(200);

      // Zero old non-draft texts stored, evicted, or hydrated; every recent mail + old draft stored.
      const stored = new Set(await storedBodyIds(driver, "acc-1"));
      const storedOld = [...stored].filter((id) => oldIds.has(id));
      const hydratedOld = hydratedIds.filter((id) => oldIds.has(id));
      expect(evictedDuringBootstrap).toBe(0);
      expect(storedOld).toEqual([]);
      expect(hydratedOld).toEqual([]);
      expect(stored.has("boot-old-draft")).toBe(true);
      for (const id of recentIds) {
        expect(stored.has(id), id).toBe(true);
      }

      // Old mail is still found locally by subject and sender.
      const subjectMatch = await store.readMailboxView({
        accountIds: ["acc-1"],
        predicate: {
          kind: "text",
          field: "any",
          value: oldOpenTarget.subject!,
          match: "phrase",
        },
        order: "newest_first",
        pageSize: 10,
        after: null,
      });
      expect(
        subjectMatch.view.conversations.map((c) => c.key.conversationId),
      ).toContain(oldOpenTarget.conversationId);

      // Opening an old mail loads its text on demand.
      const opened = engine.observeConversation(
        { accountId: "acc-1", conversationId: oldOpenTarget.conversationId! },
        { after: null, pageSize: 10 },
      );
      await waitForReady(opened);
      expect(opened.getSnapshot().data?.messages[0]?.content).toEqual({
        status: "not_requested",
      });
      await engine.ensureMessageContent({
        accountId: "acc-1",
        messageId: oldOpenTarget.id,
      });
      await engine.runUntil(nowMs + 2000);
      expect(opened.getSnapshot().data?.messages[0]?.content).toMatchObject({
        status: "available",
        html: `<p>${oldOpenTarget.body}</p>`,
      });
      opened.close();

      // Searching for a word only in an old mail's body loads it on demand.
      const searched = engine.observeMailbox({
        accountIds: ["acc-1"],
        predicate: {
          kind: "text",
          field: "body",
          value: oldSearchTarget.body,
          match: "phrase",
        },
        order: "newest_first",
        pageSize: 10,
        after: null,
      });
      await engine.runUntil(nowMs + 2000);
      await waitForReady(searched);
      expect(
        searched
          .getSnapshot()
          .data?.conversations.map((c) => c.key.conversationId),
      ).toEqual([oldSearchTarget.conversationId]);
      searched.close();
    } finally {
      await engine.close();
    }
  });

  it("does not re-store or re-queue an evicted old mail during catch-up sync (no loop)", async () => {
    const nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      {
        id: "m-old-inline",
        conversationId: "c-old-inline",
        receivedAtMs: Date.UTC(2024, 0, 1),
        body: "evicted inline body",
      },
      {
        id: "m-old-hydrate",
        conversationId: "c-old-hydrate",
        receivedAtMs: Date.UTC(2024, 0, 2),
        body: "evicted hydrate body",
      },
      {
        id: "m-fresh",
        conversationId: "c-fresh",
        receivedAtMs: BASE_NOW,
        body: "fresh",
      },
    ]);

    const hydrate = vi.fn(async () => ({
      status: "ok" as const,
      value: { changes: [], bodies: [], unresolved: [] },
    }));
    let syncRound = 0;
    const engine = createMailEngine({
      store,
      source: syncSource({
        hydrate,
        onReadChanges: async ({ position, requestId, session }) => {
          syncRound += 1;
          if (syncRound === 1) {
            return {
              status: "page",
              page: {
                session,
                requestId,
                from: position,
                to: { ...position, checkpoint: "cp-1" },
                changes: [],
                requiredHydration: [],
                roundComplete: true,
              },
            };
          }
          // Catch-up touches both already-evicted old mails (starred changed, new version)
          // and supplies an inline body for one and requiredHydration for the other.
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: { ...position, checkpoint: `cp-${syncRound}` },
              changes: [
                {
                  ...messagePatch("acc-1", {
                    id: "m-old-inline",
                    conversationId: "c-old-inline",
                    receivedAtMs: Date.UTC(2024, 0, 1),
                    body: "updated inline body",
                  }),
                  reference: {
                    provider: "google",
                    messageId: "m-old-inline",
                    conversationId: "c-old-inline",
                    version: "2",
                  },
                  fields: {
                    ...messagePatch("acc-1", {
                      id: "m-old-inline",
                      conversationId: "c-old-inline",
                      receivedAtMs: Date.UTC(2024, 0, 1),
                      body: "updated inline body",
                    }).fields,
                    starred: true,
                  },
                },
                {
                  ...messagePatch("acc-1", {
                    id: "m-old-hydrate",
                    conversationId: "c-old-hydrate",
                    receivedAtMs: Date.UTC(2024, 0, 2),
                    body: "updated hydrate body",
                  }),
                  reference: {
                    provider: "google",
                    messageId: "m-old-hydrate",
                    conversationId: "c-old-hydrate",
                    version: "2",
                  },
                  fields: {
                    ...messagePatch("acc-1", {
                      id: "m-old-hydrate",
                      conversationId: "c-old-hydrate",
                      receivedAtMs: Date.UTC(2024, 0, 2),
                      body: "updated hydrate body",
                    }).fields,
                    starred: true,
                  },
                },
              ],
              bodies: [
                {
                  key: { accountId: "acc-1", messageId: "m-old-inline" },
                  version: "2",
                  html: "<p>updated inline body</p>",
                  text: "updated inline body",
                },
              ],
              requiredHydration: [
                { accountId: "acc-1", messageId: "m-old-hydrate" },
              ],
              roundComplete: true,
            },
          };
        },
      }),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });

    try {
      // Round 1 syncs and evicts both old texts.
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-fresh"]);

      // Round 2 catch-up updates headers without re-storing or queueing bodies.
      await engine.requestSync(["acc-1"]);
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual(["m-fresh"]);
      expect(hydrate).not.toHaveBeenCalled();
      expect((await engine.getDiagnostics("acc-1")).pendingJobs).toBe(0);

      const starred = await store.readMailboxView({
        accountIds: ["acc-1"],
        predicate: { kind: "starred", value: true },
        order: "newest_first",
        pageSize: 10,
        after: null,
      });
      expect(
        starred.view.conversations.map((c) => c.key.conversationId).sort(),
      ).toEqual(["c-old-hydrate", "c-old-inline"]);
    } finally {
      await engine.close();
    }
  });

  it("with clock one year ahead and mails up to today, keeps all texts of the last 12 months and stores a new mail's text", async () => {
    const today = BASE_NOW;
    const wrongClockNow = Date.UTC(2027, 11, 25, 12, 0, 0);
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      { id: "m-ancient", receivedAtMs: Date.UTC(2024, 0, 1), body: "ancient" },
      {
        id: "m-eleven-months",
        receivedAtMs: Date.UTC(2026, 0, 15, 12, 0, 0),
        body: "eleven months old",
      },
      {
        id: "m-six-months",
        receivedAtMs: Date.UTC(2026, 5, 25, 12, 0, 0),
        body: "six months old",
      },
      { id: "m-today", receivedAtMs: today, body: "today" },
    ]);

    const hydrate = vi.fn(async ({ keys }) => ({
      status: "ok" as const,
      value: {
        changes: [],
        bodies: keys.map((key: { accountId: string; messageId: string }) => ({
          key,
          version: "1",
          html: `<p>hydrated ${key.messageId}</p>`,
          text: `hydrated ${key.messageId}`,
        })),
        unresolved: [],
      },
    }));

    let syncCalls = 0;
    const engine = createMailEngine({
      store,
      source: syncSource({
        hydrate,
        onReadChanges: async ({ position, requestId, session }) => {
          syncCalls += 1;
          if (syncCalls > 1) {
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
          }
          const newInline = messagePatch("acc-1", {
            id: "m-new-inline",
            receivedAtMs: today - 60 * 60 * 1000,
            body: "arrived an hour ago",
          });
          const newHydrate = messagePatch("acc-1", {
            id: "m-new-hydrate",
            receivedAtMs: today - 30 * 60 * 1000,
            body: "arrived half an hour ago",
          });
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: { ...position, checkpoint: "cp-new" },
              changes: [newInline, newHydrate],
              bodies: [
                {
                  key: newInline.key,
                  version: "1",
                  html: "<p>arrived an hour ago</p>",
                  text: "arrived an hour ago",
                },
              ],
              requiredHydration: [newHydrate.key],
              roundComplete: true,
            },
          };
        },
      }),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => wrongClockNow }),
    });

    try {
      await engine.runUntil(wrongClockNow + 2000);
      await engine.runUntil(wrongClockNow + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-eleven-months",
        "m-new-hydrate",
        "m-new-inline",
        "m-six-months",
        "m-today",
      ]);
      expect(hydrate).toHaveBeenCalledOnce();
    } finally {
      await engine.close();
    }
  });

  it("with the clock right, removes texts older than 12 months as before", async () => {
    const nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      {
        id: "m-older",
        receivedAtMs: Date.UTC(2025, 11, 24, 12, 0, 0),
        body: "older than 12 months",
      },
      {
        id: "m-boundary",
        receivedAtMs: Date.UTC(2025, 11, 25, 12, 0, 0),
        body: "exact 12 month boundary",
      },
      {
        id: "m-today",
        receivedAtMs: nowMs,
        body: "today",
      },
    ]);

    const engine = createMailEngine({
      store,
      source: syncSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });
    try {
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-boundary",
        "m-today",
      ]);
    } finally {
      await engine.close();
    }
  });

  it("does not run the age rule when there is no synced mail", async () => {
    let nowMs = BASE_NOW;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await store.ensureAccount({
      accountId: "acc-1",
      provider: "google",
      generation: "g1",
    });
    const evictSpy = vi.spyOn(store, "evictExpiredContent");
    const syncPageSpy = vi.spyOn(store, "applySyncPage");

    const engine = createMailEngine({
      store,
      source: syncSource(),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });
    try {
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).not.toHaveBeenCalled();
      for (const call of syncPageSpy.mock.calls) {
        expect(call[0].contentRetention).toBeUndefined();
      }

      nowMs += ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(evictSpy).not.toHaveBeenCalled();
    } finally {
      await engine.close();
    }
  });

  it("evicts an old mail after 7 days once a wrong clock is fixed even if its opening date was in the future", async () => {
    const today = BASE_NOW;
    let nowMs = Date.UTC(2027, 11, 25, 12, 0, 0);
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      {
        id: "m-old-opened",
        conversationId: "c-old-opened",
        receivedAtMs: Date.UTC(2024, 0, 1),
        body: "opened with wrong clock",
      },
      {
        id: "m-today",
        conversationId: "c-today",
        receivedAtMs: today,
        body: "today",
      },
    ]);

    let latestSyncedAt = today;
    const engine = createMailEngine({
      store,
      source: syncSource({
        onReadChanges: async ({ position, requestId, session }) => {
          if (nowMs <= latestSyncedAt || nowMs > today + 30 * ONE_DAY_MS) {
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
          }
          latestSyncedAt = nowMs;
          const fresh = messagePatch("acc-1", {
            id: `m-fresh-${nowMs}`,
            receivedAtMs: nowMs,
            body: "fresh mail",
          });
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: { ...position, checkpoint: `cp-${nowMs}` },
              changes: [fresh],
              bodies: [
                {
                  key: fresh.key,
                  version: "1",
                  html: "<p>fresh mail</p>",
                  text: "fresh mail",
                },
              ],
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
      // Open the old mail while the device clock is 1 year ahead.
      const handle = engine.observeConversation(
        { accountId: "acc-1", conversationId: "c-old-opened" },
        { after: null, pageSize: 10 },
      );
      await waitForReady(handle);
      handle.close();
      await driver.write(async () => {});

      // Correct the clock back to today. First cleanup clamps the future opening date to today.
      nowMs = today;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toContain("m-old-opened");

      // Kept through day 7.
      nowMs = today + 7 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toContain("m-old-opened");

      // Evicted on day 8.
      nowMs = today + 8 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).not.toContain(
        "m-old-opened",
      );
    } finally {
      await engine.close();
    }
  });

  it("keeps an old mail opened today for 7 days in a quiet mailbox when new mail arrives tomorrow", async () => {
    const today = BASE_NOW;
    let nowMs = today;
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      {
        id: "m-old-opened",
        conversationId: "c-old-opened",
        receivedAtMs: Date.UTC(2024, 0, 1),
        body: "opened in a quiet mailbox",
      },
      {
        id: "m-quiet-newest",
        conversationId: "c-quiet-newest",
        receivedAtMs: today - 30 * ONE_DAY_MS,
        body: "newest mail 30 days old",
      },
    ]);

    let deliveredTomorrow = false;
    const engine = createMailEngine({
      store,
      source: syncSource({
        onReadChanges: async ({ position, requestId, session }) => {
          if (!deliveredTomorrow && nowMs >= today + ONE_DAY_MS) {
            deliveredTomorrow = true;
            const tomorrowMail = messagePatch("acc-1", {
              id: "m-tomorrow",
              receivedAtMs: nowMs,
              body: "arrived tomorrow",
            });
            return {
              status: "page",
              page: {
                session,
                requestId,
                from: position,
                to: { ...position, checkpoint: "cp-tomorrow" },
                changes: [tomorrowMail],
                bodies: [
                  {
                    key: tomorrowMail.key,
                    version: "1",
                    html: "<p>arrived tomorrow</p>",
                    text: "arrived tomorrow",
                  },
                ],
                requiredHydration: [],
                roundComplete: true,
              },
            };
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
      // Open the old mail today while the newest mail is 30 days old.
      const handle = engine.observeConversation(
        { accountId: "acc-1", conversationId: "c-old-opened" },
        { after: null, pageSize: 10 },
      );
      await waitForReady(handle);
      handle.close();
      await driver.write(async () => {});

      // Day 0 clean-up must not pull today's opening date back to the clamped time.
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toContain("m-old-opened");

      // Day 1: new mail arrives and clean-up runs.
      nowMs = today + ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toContain("m-tomorrow");
      expect(await storedBodyIds(driver, "acc-1")).toContain("m-old-opened");

      // Day 6: still kept.
      nowMs = today + 6 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toContain("m-old-opened");

      // Day 8: evicted.
      nowMs = today + 8 * ONE_DAY_MS;
      await engine.runUntil(nowMs + 2000);
      expect(await storedBodyIds(driver, "acc-1")).not.toContain(
        "m-old-opened",
      );
    } finally {
      await engine.close();
    }
  });

  it("keeps a six-month-old mail when the clock is one year ahead even with a mail dated 2037", async () => {
    const today = BASE_NOW;
    const wrongClockNow = Date.UTC(2027, 11, 25, 12, 0, 0);
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      bodyCodec: nodeBodyCodec,
    });
    await seedSyncedMessages(store, "acc-1", [
      { id: "m-ancient", receivedAtMs: Date.UTC(2024, 0, 1), body: "ancient" },
      {
        id: "m-six-months",
        receivedAtMs: Date.UTC(2026, 5, 25, 12, 0, 0),
        body: "six months old",
      },
      { id: "m-today", receivedAtMs: today, body: "today" },
      {
        id: "m-future-stored",
        receivedAtMs: Date.UTC(2037, 0, 1, 12, 0, 0),
        body: "stored future date",
      },
    ]);

    let synced = false;
    const engine = createMailEngine({
      store,
      source: syncSource({
        onReadChanges: async ({ position, requestId, session }) => {
          if (synced) {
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
          }
          synced = true;
          const futureIncoming = messagePatch("acc-1", {
            id: "m-future-incoming",
            receivedAtMs: Date.UTC(2037, 5, 1, 12, 0, 0),
            body: "incoming future date",
          });
          const sixMonthsIncoming = messagePatch("acc-1", {
            id: "m-six-months-incoming",
            receivedAtMs: Date.UTC(2026, 5, 26, 12, 0, 0),
            body: "six months old incoming",
          });
          return {
            status: "page",
            page: {
              session,
              requestId,
              from: position,
              to: { ...position, checkpoint: "cp-future" },
              changes: [futureIncoming, sixMonthsIncoming],
              bodies: [
                {
                  key: futureIncoming.key,
                  version: "1",
                  html: "<p>incoming future date</p>",
                  text: "incoming future date",
                },
                {
                  key: sixMonthsIncoming.key,
                  version: "1",
                  html: "<p>six months old incoming</p>",
                  text: "six months old incoming",
                },
              ],
              requiredHydration: [],
              roundComplete: true,
            },
          };
        },
      }),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => wrongClockNow }),
    });

    try {
      await engine.runUntil(wrongClockNow + 2000);
      expect(await storedBodyIds(driver, "acc-1")).toEqual([
        "m-future-incoming",
        "m-future-stored",
        "m-six-months",
        "m-six-months-incoming",
        "m-today",
      ]);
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
  roles?: Array<"inbox" | "sent" | "draft" | "trash" | "spam">;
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
      folderId: message.roles?.includes("draft") ? "draft" : "inbox",
      labelIds: message.roles?.includes("draft") ? [] : ["INBOX"],
      categoryIds: [],
      roles: message.roles ?? ["inbox"],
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
