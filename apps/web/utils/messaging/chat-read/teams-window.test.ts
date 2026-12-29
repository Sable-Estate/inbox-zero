import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import { syncTeamsChatRead } from "./sync";
import { createTeamsChatReadClient } from "./teams-client";

const logger = createTestLogger();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("Teams reads only its window", () => {
  let db: MemoryChatReadPrisma;

  beforeEach(() => {
    db = createMemoryChatReadPrisma();
    prismaMock.current = db;
  });

  const chat = (id: string) => ({
    id,
    chatType: "oneOnOne",
    topic: null,
    members: [{ "teams:userId": "user-a" }],
  });

  const message = (id: string, at: number) => ({
    id,
    createdDateTime: new Date(at).toISOString(),
    lastModifiedDateTime: new Date(at).toISOString(),
    from: { user: { id: "user-a", displayName: "Fixture Person" } },
    body: { content: `text ${id}`, contentType: "text" },
  });

  /** Serves chats and, per chat, pages of messages newest-changed first; records every URL. */
  function graph(pages: Record<string, ReturnType<typeof message>[][]>) {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string) => {
      const url = String(input);
      urls.push(url.replace("https://graph.microsoft.com/v1.0", ""));
      const json = (body: unknown) => Response.json(body);
      const messagesMatch = url.match(/\/me\/chats\/([^/?]+)\/messages/);
      if (messagesMatch) {
        const chatId = decodeURIComponent(messagesMatch[1]);
        const page = Number(new URL(url).searchParams.get("page") ?? 0);
        const list = pages[chatId]?.[page] ?? [];
        const hasNext = page + 1 < (pages[chatId]?.length ?? 0);
        return json({
          value: list,
          ...(hasNext
            ? {
                "@odata.nextLink": `${url.split("&page=")[0]}&page=${page + 1}`,
              }
            : {}),
        });
      }
      const chatMatch = url.match(/\/me\/chats\/([^/?]+)\?/);
      if (chatMatch) return json(chat(decodeURIComponent(chatMatch[1])));
      return json({ value: Object.keys(pages).map(chat) });
    }) as unknown as typeof fetch;
    const client = createTeamsChatReadClient({
      getAccessToken: async () => "token",
      fetchImpl,
    });
    return { client, urls, fetchImpl };
  }

  async function connect() {
    return db.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        isConnected: true,
        createdAt: new Date("2020-01-01T00:00:00Z"),
      },
    });
  }

  const messageCalls = (urls: string[]) =>
    urls.filter((url) => url.includes("/messages"));

  it("asks Graph for changes inside the window, newest change first, and stops paging at its start", async () => {
    const connection = await connect();
    const now = Date.now();
    const { client, urls } = graph({
      "19:a@thread.v2": [
        [message("m1", now - HOUR), message("m2", now - 2 * HOUR)],
        // This page ends before the 30-day window: no further page is asked for.
        [message("m3", now - 29 * DAY), message("m4", now - 40 * DAY)],
        [message("m5", now - 50 * DAY)],
      ],
    });

    const result = await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      client,
      { logger },
    );

    const calls = messageCalls(urls);
    expect(calls).toHaveLength(2);
    expect(decodeURIComponent(calls[0])).toContain(
      "$orderby=lastModifiedDateTime desc&$filter=lastModifiedDateTime gt ",
    );
    expect(result.messages).toBe(3);
    expect(
      db.__store.chatReadMessage.map((m) => m.providerMessageId).sort(),
    ).toEqual(["m1", "m2", "m3"]);
    const row = db.__store.chatReadConversation[0];
    expect(row.readUntil).toBeInstanceOf(Date);
    expect(row.readFrom).toBeInstanceOf(Date);
  });

  it("the next read goes from the last complete read minus 24 hours", async () => {
    const connection = await connect();
    const now = Date.now();
    const first = graph({ "19:a@thread.v2": [[message("m1", now - HOUR)]] });
    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      first.client,
      { logger },
    );
    const readUntil = (
      db.__store.chatReadConversation[0].readUntil as Date
    ).getTime();

    const second = graph({ "19:a@thread.v2": [[message("m1", now - HOUR)]] });
    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      second.client,
      { logger },
    );
    const url = decodeURIComponent(messageCalls(second.urls)[0]);
    const since = new Date(url.split("gt ")[1]).getTime();
    expect(since).toBe(readUntil - DAY);
  });

  it("one marked conversation costs one conversation's calls", async () => {
    const connection = await connect();
    const now = Date.now();
    const { client, urls } = graph({
      "19:marked@thread.v2": [[message("m1", now - HOUR)]],
      "19:other-1@thread.v2": [[message("o1", now - HOUR)]],
      "19:other-2@thread.v2": [[message("o2", now - HOUR)]],
    });

    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      client,
      { logger, onlyProviderConversationIds: ["19:marked@thread.v2"] },
    );

    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/me/chats/19%3Amarked%40thread.v2?");
    expect(messageCalls(urls)).toHaveLength(1);
    expect(db.__store.chatReadMessage.map((m) => m.providerMessageId)).toEqual([
      "m1",
    ]);
  });
  it("removes a message Graph reports as deleted and keeps the rest", async () => {
    const connection = await connect();
    const now = Date.now();
    const first = graph({
      "19:a@thread.v2": [
        [message("m1", now - HOUR), message("m2", now - 2 * HOUR)],
      ],
    });
    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      first.client,
      { logger },
    );
    const second = graph({
      "19:a@thread.v2": [
        [
          {
            ...message("m2", now - 2 * HOUR),
            deletedDateTime: new Date(now).toISOString(),
          },
        ],
      ],
    });
    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      second.client,
      { logger },
    );
    expect(db.__store.chatReadMessage.map((m) => m.providerMessageId)).toEqual([
      "m1",
    ]);
  });

  it("removes a chat the person left, with its messages", async () => {
    const connection = await connect();
    const now = Date.now();
    const both = graph({
      "19:a@thread.v2": [[message("m1", now - HOUR)]],
      "19:b@thread.v2": [[message("m2", now - HOUR)]],
    });
    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      both.client,
      { logger },
    );
    const one = graph({ "19:a@thread.v2": [[message("m1", now - HOUR)]] });
    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      one.client,
      { logger },
    );
    expect(
      db.__store.chatReadConversation.map((row) => row.providerConversationId),
    ).toEqual(["19:a@thread.v2"]);
    expect(db.__store.chatReadMessage.map((m) => m.providerMessageId)).toEqual([
      "m1",
    ]);
  });

  describe("a chat the person left, whatever the clock does", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function readTwiceLeavingB(deps: { now?: () => number } = {}) {
      const connection = await connect();
      const now = Date.now();
      const both = graph({
        "19:a@thread.v2": [[message("m1", now - HOUR)]],
        "19:b@thread.v2": [[message("m2", now - HOUR)]],
      });
      const one = graph({ "19:a@thread.v2": [[message("m1", now - HOUR)]] });
      for (const { client } of [both, one]) {
        await syncTeamsChatRead(
          { id: connection.id, createdAt: connection.createdAt },
          client,
          { logger, ...deps },
        );
      }
      return db.__store.chatReadConversation.map(
        (row) => row.providerConversationId,
      );
    }

    it.each([
      "2026-12-28T10:59:59.999Z",
      "2026-12-28T11:00:00.000Z",
      "2026-12-28T23:59:59.999Z",
      "2027-01-01T00:00:00.000Z",
    ])("is removed when time stands still at %s", async (at) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(at));
      expect(await readTwiceLeavingB()).toEqual(["19:a@thread.v2"]);
    });

    it.each([
      ["behind", -2000],
      ["ahead of", 2000],
    ])("is removed when the app clock runs %s the database clock", async (_name, skew) => {
      expect(await readTwiceLeavingB({ now: () => Date.now() + skew })).toEqual(
        ["19:a@thread.v2"],
      );
    });
  });

  describe("a marked chat that can no longer be read", () => {
    async function seedMarkedChat(
      status: number | "network",
      options: {
        headers?: Record<string, string>;
        deps?: Record<string, unknown>;
      } = {},
    ) {
      const connection = await connect();
      const row = await db.chatReadConversation.create({
        data: {
          connectionId: connection.id,
          providerConversationId: "19:a@thread.v2",
          kind: "DM",
          participantIds: [],
          pendingFetch: true,
        },
      });
      await db.chatReadMessage.create({
        data: {
          connectionId: connection.id,
          conversationId: row.id,
          providerMessageId: "m1",
          sentAt: new Date(),
          text: "synthetic",
        },
      });
      const fetchImpl = vi.fn(async () => {
        if (status === "network") throw new Error("fetch failed");
        return new Response("{}", { status, headers: options.headers });
      }) as unknown as typeof fetch;
      const client = createTeamsChatReadClient({
        getAccessToken: async () => "token",
        fetchImpl,
      });
      const result = await syncTeamsChatRead(
        { id: connection.id, createdAt: connection.createdAt },
        client,
        {
          logger,
          sleep: async () => {},
          onlyProviderConversationIds: ["19:a@thread.v2"],
          ...options.deps,
        },
      );
      return result;
    }

    it("403 for one chat keeps its messages and clears its mark", async () => {
      const result = await seedMarkedChat(403);
      expect(db.__store.chatReadMessage).toHaveLength(1);
      expect(db.__store.chatReadConversation).toHaveLength(1);
      expect(db.__store.chatReadConversation[0].pendingFetch).toBe(false);
      expect(result.failedConversations).toHaveLength(1);
    });

    it.each([
      ["503", 503],
      ["a network error", "network"],
      ["408", 408],
    ] as const)("%s keeps the mark for the next run", async (_name, status) => {
      const result = await seedMarkedChat(status);
      expect(db.__store.chatReadConversation[0].pendingFetch).toBe(true);
      expect(db.__store.chatReadMessage).toHaveLength(1);
      expect(result.failedConversations).toHaveLength(1);
    });

    it("429 keeps the mark for the next run", async () => {
      await seedMarkedChat(429, { headers: { "retry-after": "1" } });
      expect(db.__store.chatReadConversation[0].pendingFetch).toBe(true);
    });

    it("a 429 with a wait of 120 seconds near the deadline ends the run in time and keeps the mark", async () => {
      let now = Date.now();
      const slept: number[] = [];
      const result = await seedMarkedChat(429, {
        headers: { "retry-after": "120" },
        deps: {
          now: () => now,
          deadlineAt: now + 30_000,
          sleep: async (ms: number) => {
            slept.push(ms);
            now += ms;
          },
        },
      });
      expect(result.stopped).toBe("deadline");
      expect(slept.reduce((a, b) => a + b, 0)).toBeLessThan(30_000);
      expect(db.__store.chatReadConversation[0].pendingFetch).toBe(true);
    });

    it("a lost lease keeps the mark and stops the run", async () => {
      const result = await seedMarkedChat(503, {
        deps: { keepLease: async () => false },
      });
      expect(result.stopped).toBe("lease_lost");
      expect(db.__store.chatReadConversation[0].pendingFetch).toBe(true);
    });

    it("404 for one chat removes it with its messages", async () => {
      await seedMarkedChat(404);
      expect(db.__store.chatReadMessage).toHaveLength(0);
      expect(db.__store.chatReadConversation).toHaveLength(0);
    });
  });

  describe("removing conversations the list no longer holds", () => {
    const sync = (
      connection: Awaited<ReturnType<typeof connect>>,
      client: ReturnType<typeof graph>["client"],
    ) =>
      syncTeamsChatRead(
        { id: connection.id, createdAt: connection.createdAt },
        client,
        { logger },
      );

    async function seedStored(connectionId: string) {
      const row = await db.chatReadConversation.create({
        data: {
          connectionId,
          providerConversationId: "19:left@thread.v2",
          kind: "DM",
          participantIds: [],
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
      });
      await db.chatReadMessage.create({
        data: {
          connectionId,
          conversationId: row.id,
          providerMessageId: "left-m",
          sentAt: new Date(),
          text: "synthetic",
        },
      });
    }

    it("an empty list removes nothing", async () => {
      const connection = await connect();
      await seedStored(connection.id);
      await sync(connection, graph({}).client);
      expect(db.__store.chatReadConversation).toHaveLength(1);
      expect(db.__store.chatReadMessage).toHaveLength(1);
    });

    it("a conversation that arrives live while the list is read stays", async () => {
      const connection = await connect();
      const now = Date.now();
      const served = graph({ "19:a@thread.v2": [[message("m1", now - HOUR)]] });
      const realFetch = vi.fn(async (input: string, init?: RequestInit) => {
        const response = await served.fetchImpl(input, init);
        if (!String(input).includes("/messages")) {
          await db.chatReadConversation.create({
            data: {
              connectionId: connection.id,
              providerConversationId: "19:live@thread.v2",
              kind: "DM",
              participantIds: [],
            },
          });
        }
        return response;
      }) as unknown as typeof fetch;
      const client = createTeamsChatReadClient({
        getAccessToken: async () => "token",
        fetchImpl: realFetch,
      });
      await sync(connection, client);
      expect(
        db.__store.chatReadConversation
          .map((row) => row.providerConversationId)
          .sort(),
      ).toEqual(["19:a@thread.v2", "19:live@thread.v2"]);
    });
  });

  it("reads no chat after the run's deadline and records no complete pass", async () => {
    const connection = await connect();
    const now = Date.now();
    const served = graph({
      "19:a@thread.v2": [[message("m1", now - HOUR)]],
      "19:b@thread.v2": [[message("m2", now - HOUR)]],
    });
    const result = await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      served.client,
      { logger, deadlineAt: now - 1 },
    );
    expect(result.stopped).toBe("deadline");
    expect(messageCalls(served.urls)).toHaveLength(0);
    expect(db.__store.chatReadConnection[0].lastSyncedAt ?? null).toBeNull();
  });

  it("no log line carries a message text or a conversation name", async () => {
    const connection = await connect();
    const lines: unknown[][] = [];
    const record = (...args: unknown[]) => {
      lines.push(args);
    };
    const recording = {
      info: record,
      warn: record,
      error: record,
      trace: record,
      debug: record,
      with: () => recording,
    } as unknown as Parameters<typeof syncTeamsChatRead>[2]["logger"];
    const fetchImpl = vi.fn(async (input: string) => {
      const url = String(input);
      if (url.includes("/messages")) return new Response("{}", { status: 403 });
      return Response.json({
        value: [{ ...chat("19:a@thread.v2"), topic: "SECRET-TOPIC-NAME" }],
      });
    }) as unknown as typeof fetch;
    const client = createTeamsChatReadClient({
      getAccessToken: async () => "token",
      fetchImpl,
    });
    const result = await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      client,
      { logger: recording },
    );
    expect(result.failedConversations).toHaveLength(1);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain("SECRET-TOPIC-NAME");
  });
});
