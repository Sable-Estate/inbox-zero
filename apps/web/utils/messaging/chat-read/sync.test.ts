import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

vi.mock("@/utils/redis", () => ({
  redis: { eval: vi.fn().mockRejectedValue(new Error("no redis in tests")) },
}));

import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import { SLACK_CHAT_READ_METHODS } from "./slack-client";
import { markChatConversationRead } from "./store";
import {
  ingestLiveChatMessage,
  syncSlackChatRead,
  syncTeamsChatRead,
} from "./sync";
import { createTeamsChatReadClient } from "./teams-client";

const logger = createTestLogger();
const nowSeconds = Math.floor(Date.now() / 1000);

function slackJson(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify({ ok: true, ...body }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

type RecordedCall = { url: string; method: string };

/**
 * Serves fixture Slack responses keyed by API method. `failures` lets a test
 * make one method return 429 or 500 a given number of times first.
 */
function createSlackFetch(
  routes: Record<
    string,
    (params: URLSearchParams, callIndex: number) => Response
  >,
) {
  const calls: RecordedCall[] = [];
  const counts = new Map<string, number>();

  const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET" });
    const method = url.split("/api/")[1];
    const seen = (counts.get(method) ?? 0) + 1;
    counts.set(method, seen);
    const route = routes[method];
    if (!route) return slackJson({}, { status: 404 });
    return route(new URLSearchParams(String(init?.body ?? "")), seen);
  }) as unknown as typeof fetch;

  return { fetchImpl, calls };
}

const baseSlackRoutes = {
  "auth.test": () =>
    slackJson({ user_id: "U_OWNER", team_id: "T_FIXTURE", team: "Fixture" }),
  "users.list": () =>
    slackJson({
      members: [
        { id: "U_OWNER", real_name: "Owner Person" },
        { id: "U_OTHER", profile: { display_name: "other.person" } },
      ],
      response_metadata: { next_cursor: "" },
    }),
};

describe("syncSlackChatRead", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  // Linked well before any fixture message, so "read before linking" never
  // quietly marks a fixture message read by accident.
  const LINKED_AT = new Date("2020-01-01T00:00:00Z");

  async function connect() {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_FIXTURE",
        emailAccountId: "account-1",
        scopes: "channels:history",
        accessToken: "xoxp-fixture",
        isConnected: true,
        createdAt: LINKED_AT,
      },
    });
    return {
      id: connection.id,
      accessToken: "xoxp-fixture",
      workspaceId: "T_FIXTURE",
      createdAt: LINKED_AT,
    };
  }

  it("keeps only conversations the person has joined and records them as a member", async () => {
    const connection = { ...(await connect()), providerUserId: "U_OWNER" };
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [
            {
              id: "C_JOINED",
              name: "joined",
              is_channel: true,
              is_member: true,
            },
            {
              id: "C_NOT_JOINED",
              name: "other",
              is_channel: true,
              is_member: false,
            },
          ],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": () =>
        slackJson({ messages: [], has_more: false }),
    });

    await syncSlackChatRead(connection, {
      logger,
      fetchImpl,
      sleep: async () => {},
    });

    expect(
      prisma.__store.chatReadConversation.map((row) => [
        row.providerConversationId,
        row.participantIds,
      ]),
    ).toEqual([["C_JOINED", ["U_OWNER"]]]);
  });

  it("keeps direct messages, which Slack lists without is_member", async () => {
    const connection = { ...(await connect()), providerUserId: "U_OWNER" };
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "D_DM", is_im: true, user: "U_OTHER" }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": () =>
        slackJson({ messages: [], has_more: false }),
    });

    await syncSlackChatRead(connection, {
      logger,
      fetchImpl,
      sleep: async () => {},
    });

    expect(
      prisma.__store.chatReadConversation.map((row) => [
        row.providerConversationId,
        row.kind,
      ]),
    ).toEqual([["D_DM", "DM"]]);
  });

  it("reads the last 30 days of every conversation, paged", async () => {
    const connection = await connect();
    const { fetchImpl, calls } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": (_params, callIndex) =>
        callIndex === 1
          ? slackJson({
              channels: [{ id: "C_ONE", name: "one", is_channel: true }],
              response_metadata: { next_cursor: "page-2" },
            })
          : slackJson({
              channels: [{ id: "D_TWO", user: "U_OTHER", is_im: true }],
              response_metadata: { next_cursor: "" },
            }),
      "conversations.history": (_params) =>
        slackJson({
          messages: [
            {
              ts: `${nowSeconds}.000100`,
              user: "U_OTHER",
              text: "fixture reply root",
              reply_count: 1,
            },
            {
              ts: `${nowSeconds - 60}.000100`,
              user: "U_OWNER",
              text: "fixture older",
            },
          ],
          has_more: false,
        }),
      "conversations.replies": () =>
        slackJson({
          messages: [
            {
              ts: `${nowSeconds}.000100`,
              user: "U_OTHER",
              text: "fixture reply root",
            },
            {
              ts: `${nowSeconds + 1}.000100`,
              user: "U_OWNER",
              text: "fixture reply",
              thread_ts: `${nowSeconds}.000100`,
            },
          ],
          has_more: false,
        }),
    });

    const sleep = vi.fn(async () => {});
    const result = await syncSlackChatRead(connection, {
      logger,
      fetchImpl,
      sleep,
    });

    expect(result.conversations).toBe(2);
    expect(prisma.__store.chatReadConversation).toHaveLength(2);
    expect(prisma.__store.chatReadConversation.map((row) => row.kind)).toEqual([
      "CHANNEL",
      "DM",
    ]);
    expect(prisma.__store.chatReadConversation[1].name).toBe("other.person");

    // Three messages: two from history plus one reply (the root is not duplicated).
    expect(prisma.__store.chatReadMessage).toHaveLength(3);
    expect(
      prisma.__store.chatReadMessage.map((row) => row.providerMessageId),
    ).toEqual([
      `${nowSeconds}.000100`,
      `${nowSeconds - 60}.000100`,
      `${nowSeconds + 1}.000100`,
    ]);
    expect(result.messages).toBe(3);
    expect(sleep).not.toHaveBeenCalled();

    const oldestSent = calls
      .filter((call) => call.url.endsWith("/conversations.history"))
      .map(() => null);
    expect(oldestSent).toHaveLength(2);
  });

  it("asks for a 30-day window", async () => {
    const connection = await connect();
    const oldestSeen: number[] = [];
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": (params) => {
        oldestSeen.push(Number(params.get("oldest")));
        return slackJson({ messages: [], has_more: false });
      },
    });

    await syncSlackChatRead(connection, { logger, fetchImpl });

    expect(oldestSeen).toHaveLength(1);
    const thirtyDays = 30 * 24 * 60 * 60;
    expect(
      Math.abs(nowSeconds - thirtyDays - oldestSeen[0]),
    ).toBeLessThanOrEqual(5);
  });

  it("backs off for the provider's Retry-After and then succeeds", async () => {
    const connection = await connect();
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": (_params, callIndex) =>
        callIndex === 1
          ? new Response(JSON.stringify({ ok: false, error: "rate_limited" }), {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "7",
              },
            })
          : slackJson({
              messages: [
                {
                  ts: `${nowSeconds}.000100`,
                  user: "U_OTHER",
                  text: "after backoff",
                },
              ],
              has_more: false,
            }),
    });

    const sleep = vi.fn(async () => {});
    const result = await syncSlackChatRead(connection, {
      logger,
      fetchImpl,
      sleep,
    });

    expect(sleep).toHaveBeenCalledWith(7000);
    expect(result.failedConversations).toEqual([]);
    expect(prisma.__store.chatReadMessage).toHaveLength(1);
  });

  it("records a failure on one conversation and still syncs the rest", async () => {
    const connection = await connect();
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [
            { id: "C_HOT", name: "hot", is_channel: true },
            { id: "C_FINE", name: "fine", is_channel: true },
          ],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": (params) =>
        params.get("channel") === "C_HOT"
          ? new Response(JSON.stringify({ ok: false, error: "rate_limited" }), {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "1",
              },
            })
          : slackJson({
              messages: [
                {
                  ts: `${nowSeconds}.000200`,
                  user: "U_OTHER",
                  text: "fine message",
                },
              ],
              has_more: false,
            }),
    });

    const result = await syncSlackChatRead(connection, {
      logger,
      fetchImpl,
      sleep: async () => {},
    });

    expect(result.failedConversations).toHaveLength(1);
    expect(result.failedConversations[0].providerConversationId).toBe("C_HOT");
    expect(result.rateLimited).toBe(1);
    expect(prisma.__store.chatReadMessage).toHaveLength(1);

    const hot = prisma.__store.chatReadConversation.find(
      (row) => row.providerConversationId === "C_HOT",
    );
    expect(hot?.syncError).toBeTruthy();
    expect(hot?.syncCursor ?? null).toBeNull();
  });

  it("returns a failure result instead of throwing when there is no token", async () => {
    const result = await syncSlackChatRead(
      { id: "connection-x", accessToken: null, workspaceId: "T_FIXTURE" },
      { logger },
    );
    expect(result.failedConversations[0].reason).toBe("missing_access_token");
  });

  it("only ever calls read-only Slack methods with a bearer user token", async () => {
    const connection = await connect();
    const { fetchImpl, calls } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": () =>
        slackJson({ messages: [], has_more: false }),
    });

    await syncSlackChatRead(connection, { logger, fetchImpl });

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const method = call.url.split("/api/")[1];
      expect(SLACK_CHAT_READ_METHODS).toContain(method);
      expect(method).not.toMatch(/postMessage|update|delete|reactions|join/i);
    }
  });

  it("reads Slack's own last_read: at-or-before is read, newer is unread, the owner's own message is always read", async () => {
    const connection = { ...(await connect()), providerUserId: "U_OWNER" };
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.info": () =>
        slackJson({ channel: { last_read: `${nowSeconds - 30}.000000` } }),
      "conversations.history": () =>
        slackJson({
          messages: [
            { ts: `${nowSeconds - 60}.000100`, user: "U_OTHER", text: "old" },
            { ts: `${nowSeconds}.000100`, user: "U_OTHER", text: "new" },
            {
              ts: `${nowSeconds}.000200`,
              user: "U_OWNER",
              text: "my own, still new",
            },
          ],
          has_more: false,
        }),
    });

    await syncSlackChatRead(connection, { logger, fetchImpl, sleep: vi.fn() });

    const byText = Object.fromEntries(
      prisma.__store.chatReadMessage.map((row) => [row.text, row.isRead]),
    );
    expect(byText.old).toBe(true);
    expect(byText.new).toBe(false);
    expect(byText["my own, still new"]).toBe(true);
  });

  it("treats history from before linking as read when Slack gives no last_read", async () => {
    const connection = await connect(); // linked 2020-01-01
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": () =>
        slackJson({
          messages: [
            {
              ts: `${Math.floor(new Date("2019-06-01").getTime() / 1000)}.000100`,
              user: "U_OTHER",
              text: "before linking",
            },
            {
              ts: `${nowSeconds}.000100`,
              user: "U_OTHER",
              text: "after linking",
            },
          ],
          has_more: false,
        }),
    });

    await syncSlackChatRead(connection, { logger, fetchImpl, sleep: vi.fn() });

    const byText = Object.fromEntries(
      prisma.__store.chatReadMessage.map((row) => [row.text, row.isRead]),
    );
    expect(byText["before linking"]).toBe(true);
    expect(byText["after linking"]).toBe(false);
  });

  it("never un-reads a message marked read locally, even when the provider's last_read is older", async () => {
    const connection = { ...(await connect()), providerUserId: "U_OWNER" };
    const ts = `${nowSeconds}.000100`;
    const { fetchImpl: firstFetch } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.info": () => slackJson({ channel: {} }),
      "conversations.history": () =>
        slackJson({
          messages: [{ ts, user: "U_OTHER", text: "msg" }],
          has_more: false,
        }),
    });
    await syncSlackChatRead(connection, {
      logger,
      fetchImpl: firstFetch,
      sleep: vi.fn(),
    });
    expect(prisma.__store.chatReadMessage[0].isRead).toBe(false);

    const conversationId = prisma.__store.chatReadConversation[0].id;
    await markChatConversationRead({
      emailAccountId: "account-1",
      conversationId,
    });
    expect(prisma.__store.chatReadMessage[0].isRead).toBe(true);

    // Resync with a `last_read` far older than the message: still read.
    const { fetchImpl: secondFetch } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.info": () =>
        slackJson({ channel: { last_read: `${nowSeconds - 3600}.000000` } }),
      "conversations.history": () =>
        slackJson({
          messages: [{ ts, user: "U_OTHER", text: "msg" }],
          has_more: false,
        }),
    });
    await syncSlackChatRead(connection, {
      logger,
      fetchImpl: secondFetch,
      sleep: vi.fn(),
    });

    expect(prisma.__store.chatReadMessage[0].isRead).toBe(true);
    expect(prisma.__store.chatReadConversation[0].unreadCount).toBe(0);
  });

  it("a busy Slack is not read as 'no marker': one 429 on conversations.info, then an answer, and the marker is used", async () => {
    const connection = { ...(await connect()), providerUserId: "U_OWNER" };
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": () =>
        slackJson({
          messages: [
            { ts: `${nowSeconds - 60}.000100`, user: "U_OTHER", text: "old" },
            { ts: `${nowSeconds}.000100`, user: "U_OTHER", text: "new" },
          ],
          has_more: false,
        }),
      "conversations.info": (_params, callIndex) =>
        callIndex === 1
          ? new Response(JSON.stringify({ ok: false, error: "rate_limited" }), {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "3",
              },
            })
          : slackJson({ channel: { last_read: `${nowSeconds - 30}.000000` } }),
    });

    const sleep = vi.fn(async () => {});
    await syncSlackChatRead(connection, { logger, fetchImpl, sleep });

    expect(sleep).toHaveBeenCalledWith(3000);
    const byText = Object.fromEntries(
      prisma.__store.chatReadMessage.map((row) => [row.text, row.isRead]),
    );
    // The marker from the retried call (last_read = now - 30s) was used, not
    // the "no marker" fallback that an un-retried 429 would have produced.
    expect(byText.old).toBe(true);
    expect(byText.new).toBe(false);
  });

  it("a Slack that is busy on every attempt backs off through retries before giving up, without failing the conversation", async () => {
    const connection = { ...(await connect()), providerUserId: "U_OWNER" };
    const readTs = `${nowSeconds - 60}.000100`;
    const { fetchImpl, calls } = createSlackFetch({
      ...baseSlackRoutes,
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.info": () =>
        new Response(JSON.stringify({ ok: false, error: "rate_limited" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "1" },
        }),
      "conversations.history": () =>
        slackJson({
          messages: [{ ts: readTs, user: "U_OTHER", text: "msg" }],
          has_more: false,
        }),
    });
    const sleep = vi.fn(async () => {});

    const result = await syncSlackChatRead(connection, {
      logger,
      fetchImpl,
      sleep,
    });

    // Retried more than once before giving up on this call specifically — a
    // plain try/catch around a single request, as before, would have given
    // up after the very first 429 with no backoff at all.
    const infoCalls = calls.filter((call) =>
      call.url.endsWith("/conversations.info"),
    );
    expect(infoCalls.length).toBeGreaterThan(1);
    expect(sleep).toHaveBeenCalledWith(1000);
    // The backoff running out on this one call is not a sync failure: the
    // message is still stored, just with no marker to judge it by.
    expect(result.failedConversations).toEqual([]);
    expect(prisma.__store.chatReadMessage).toHaveLength(1);
  });
});

describe("syncTeamsChatRead", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  function graphFetch(routes: Record<string, (callIndex: number) => Response>) {
    const calls: RecordedCall[] = [];
    const counts = new Map<string, number>();
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET" });
      const key = url
        .replace("https://graph.microsoft.com/v1.0", "")
        .split("?")[0];
      const seen = (counts.get(key) ?? 0) + 1;
      counts.set(key, seen);
      const route = routes[key];
      if (!route) {
        return new Response(JSON.stringify({ value: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return route(seen);
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  it("keeps only the last 30 days, skips deleted messages and strips HTML", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "graph-token",
        isConnected: true,
        createdAt: new Date("2020-01-01T00:00:00Z"),
      },
    });

    const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const ancient = new Date(Date.now() - 90 * 86_400_000).toISOString();

    const { fetchImpl, calls } = graphFetch({
      "/me/chats": () =>
        json({
          value: [
            {
              id: "19:chat-one@thread.v2",
              chatType: "oneOnOne",
              topic: null,
              members: [{ "teams:userId": "user-a" }],
            },
          ],
        }),
      [`/me/chats/${encodeURIComponent("19:chat-one@thread.v2")}/messages`]:
        () =>
          json({
            value: [
              {
                id: "msg-recent",
                createdDateTime: recent,
                from: { user: { id: "user-a", displayName: "Fixture Person" } },
                body: {
                  content: "<p>hello <b>fixture</b></p>",
                  contentType: "html",
                },
                webUrl: "https://teams.microsoft.com/l/message/msg-recent",
              },
              {
                id: "msg-ancient",
                createdDateTime: ancient,
                from: { user: { id: "user-a", displayName: "Fixture Person" } },
                body: { content: "too old", contentType: "text" },
              },
              {
                id: "msg-deleted",
                createdDateTime: recent,
                deletedDateTime: recent,
                from: null,
                body: { content: "gone", contentType: "text" },
              },
            ],
          }),
    });

    const client = createTeamsChatReadClient({
      getAccessToken: async () => "graph-token",
      fetchImpl,
    });

    const result = await syncTeamsChatRead(
      {
        id: connection.id,
        providerUserId: connection.providerUserId,
        createdAt: connection.createdAt,
      },
      client,
      { logger },
    );

    expect(result.conversations).toBe(1);
    expect(prisma.__store.chatReadConversation[0]).toMatchObject({
      kind: "DM",
      participantIds: ["user-a"],
    });
    expect(prisma.__store.chatReadMessage).toHaveLength(1);
    expect(prisma.__store.chatReadMessage[0]).toMatchObject({
      providerMessageId: "msg-recent",
      senderName: "Fixture Person",
      text: "hello fixture",
      permalink: "https://teams.microsoft.com/l/message/msg-recent",
    });

    // Every chat and message request is a GET; only /subscriptions may mutate.
    for (const call of calls) {
      if (call.url.includes("/subscriptions")) continue;
      expect(call.method).toBe("GET");
      expect(call.url).toMatch(/\/me(\/chats|\/chats\/[^/]+\/messages)/);
    }
  });

  it("reads viewpoint.lastMessageReadDateTime: at-or-before is read, newer is unread, the owner's own message is always read", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "graph-token",
        providerUserId: "owner-id",
        isConnected: true,
        createdAt: new Date("2020-01-01T00:00:00Z"),
      },
    });
    const lastRead = new Date(Date.now() - 60_000).toISOString();
    const older = new Date(Date.now() - 120_000).toISOString();
    const newer = new Date(Date.now() - 1000).toISOString();

    const { fetchImpl } = graphFetch({
      "/me/chats": () =>
        json({
          value: [
            {
              id: "19:chat-one@thread.v2",
              chatType: "oneOnOne",
              topic: null,
              viewpoint: { lastMessageReadDateTime: lastRead },
            },
          ],
        }),
      [`/me/chats/${encodeURIComponent("19:chat-one@thread.v2")}/messages`]:
        () =>
          json({
            value: [
              {
                id: "msg-older",
                createdDateTime: older,
                from: { user: { id: "other-id", displayName: "Other" } },
                body: { content: "older", contentType: "text" },
              },
              {
                id: "msg-newer",
                createdDateTime: newer,
                from: { user: { id: "other-id", displayName: "Other" } },
                body: { content: "newer", contentType: "text" },
              },
              {
                id: "msg-own",
                createdDateTime: newer,
                from: { user: { id: "owner-id", displayName: "Owner" } },
                body: { content: "my own message", contentType: "text" },
              },
            ],
          }),
    });

    const client = createTeamsChatReadClient({
      getAccessToken: async () => "graph-token",
      fetchImpl,
    });

    await syncTeamsChatRead(
      {
        id: connection.id,
        providerUserId: connection.providerUserId,
        createdAt: connection.createdAt,
      },
      client,
      { logger },
    );

    const byText = Object.fromEntries(
      prisma.__store.chatReadMessage.map((row) => [row.text, row.isRead]),
    );
    expect(byText.older).toBe(true);
    expect(byText.newer).toBe(false);
    expect(byText["my own message"]).toBe(true);
  });

  it("treats the never-read sentinel as no viewpoint, falling back to read-before-linking", async () => {
    const linkedAt = new Date();
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "graph-token",
        providerUserId: "owner-id",
        isConnected: true,
        createdAt: linkedAt,
      },
    });
    const beforeLinking = new Date(linkedAt.getTime() - 60_000).toISOString();
    const afterLinking = new Date(linkedAt.getTime() + 60_000).toISOString();

    const { fetchImpl } = graphFetch({
      "/me/chats": () =>
        json({
          value: [
            {
              id: "19:chat-never-read@thread.v2",
              chatType: "oneOnOne",
              topic: null,
              viewpoint: { lastMessageReadDateTime: "0001-01-01T00:00:00Z" },
            },
          ],
        }),
      [`/me/chats/${encodeURIComponent("19:chat-never-read@thread.v2")}/messages`]:
        () =>
          json({
            value: [
              {
                id: "msg-before",
                createdDateTime: beforeLinking,
                from: { user: { id: "other-id", displayName: "Other" } },
                body: { content: "before linking", contentType: "text" },
              },
              {
                id: "msg-after",
                createdDateTime: afterLinking,
                from: { user: { id: "other-id", displayName: "Other" } },
                body: { content: "after linking", contentType: "text" },
              },
            ],
          }),
    });

    const client = createTeamsChatReadClient({
      getAccessToken: async () => "graph-token",
      fetchImpl,
    });

    await syncTeamsChatRead(
      {
        id: connection.id,
        providerUserId: connection.providerUserId,
        createdAt: connection.createdAt,
      },
      client,
      { logger },
    );

    const byText = Object.fromEntries(
      prisma.__store.chatReadMessage.map((row) => [row.text, row.isRead]),
    );
    expect(byText["before linking"]).toBe(true);
    expect(byText["after linking"]).toBe(false);
  });
});

describe("ingestLiveChatMessage", () => {
  it("counts a redelivered event once", async () => {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_FIXTURE",
        emailAccountId: "account-1",
        scopes: "channels:history",
        accessToken: "xoxp-fixture",
        isConnected: true,
      },
    });
    const event = {
      connectionId: connection.id as string,
      providerConversationId: "C_ONE",
      message: {
        providerMessageId: "1700000000.000100",
        senderId: "U_OTHER",
        senderName: "Other",
        sentAt: new Date("2026-12-20T09:00:00Z"),
        text: "fixture",
        permalink: null,
        threadId: null,
      },
      logger,
    };

    await ingestLiveChatMessage(event);
    await ingestLiveChatMessage(event);
    await ingestLiveChatMessage({
      ...event,
      message: { ...event.message, providerMessageId: "1700000001.000100" },
    });

    expect(prisma.__store.chatReadMessage).toHaveLength(2);
    expect(prisma.__store.chatReadConversation[0].unreadCount).toBe(2);
  });

  it("never moves lastMessageAt backward when an old message arrives late", async () => {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_FIXTURE",
        emailAccountId: "account-1",
        scopes: "channels:history",
        accessToken: "xoxp-fixture",
        isConnected: true,
      },
    });

    await ingestLiveChatMessage({
      connectionId: connection.id as string,
      providerConversationId: "C_ONE",
      message: {
        providerMessageId: "1700000100.000100",
        senderId: "U_OTHER",
        senderName: "Other",
        sentAt: new Date("2026-12-20T09:05:00Z"),
        text: "already newest",
        permalink: null,
        threadId: null,
      },
      logger,
    });
    const afterFirst = prisma.__store.chatReadConversation[0].lastMessageAt;

    // A message timestamped earlier than what is already stored, delivered late.
    await ingestLiveChatMessage({
      connectionId: connection.id as string,
      providerConversationId: "C_ONE",
      message: {
        providerMessageId: "1700000000.000100",
        senderId: "U_OTHER",
        senderName: "Other",
        sentAt: new Date("2026-12-20T09:00:00Z"),
        text: "arrived late",
        permalink: null,
        threadId: null,
      },
      logger,
    });

    expect(prisma.__store.chatReadConversation[0].lastMessageAt).toEqual(
      afterFirst,
    );
  });
});

describe("no message text or sender name in logs", () => {
  const TEXT_MARKER = "SECRET_MESSAGE_TEXT_MARKER";
  const NAME_MARKER = "Secret Sender Name Marker";

  function captureConsole() {
    return {
      info: vi.spyOn(console, "log").mockImplementation(() => undefined),
      warn: vi.spyOn(console, "warn").mockImplementation(() => undefined),
      error: vi.spyOn(console, "error").mockImplementation(() => undefined),
    };
  }

  function allLoggedText(spies: ReturnType<typeof captureConsole>): string {
    return [
      ...spies.info.mock.calls,
      ...spies.warn.mock.calls,
      ...spies.error.mock.calls,
    ]
      .flat()
      .map(String)
      .join("\n");
  }

  it("never logs a message's text or sender name while syncing Slack", async () => {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_FIXTURE",
        emailAccountId: "account-1",
        scopes: "channels:history",
        accessToken: "xoxp-fixture",
        providerUserId: "U_OWNER",
        isConnected: true,
      },
    });
    const { fetchImpl } = createSlackFetch({
      ...baseSlackRoutes,
      "users.list": () =>
        slackJson({
          members: [{ id: "U_OTHER", real_name: NAME_MARKER }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.list": () =>
        slackJson({
          channels: [{ id: "C_ONE", name: "one", is_channel: true }],
          response_metadata: { next_cursor: "" },
        }),
      "conversations.history": () =>
        slackJson({
          messages: [
            { ts: `${nowSeconds}.000100`, user: "U_OTHER", text: TEXT_MARKER },
          ],
          has_more: false,
        }),
    });
    const spies = captureConsole();

    await syncSlackChatRead(
      { ...connection, createdAt: new Date("2020-01-01") },
      { logger, fetchImpl, sleep: vi.fn() },
    );

    const logged = allLoggedText(spies);
    expect(logged).not.toContain(TEXT_MARKER);
    expect(logged).not.toContain(NAME_MARKER);
    spies.info.mockRestore();
    spies.warn.mockRestore();
    spies.error.mockRestore();
  });

  it("never logs a message's text or sender name while syncing Teams, even on a conversation sync failure", async () => {
    const prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "graph-token",
        isConnected: true,
      },
    });
    const fetchImpl = vi.fn(async (input: string) => {
      const url = String(input);
      if (url.includes("/messages")) {
        // Force the per-conversation failure path, which logs a warning.
        return new Response("", { status: 500 });
      }
      return new Response(
        JSON.stringify({
          value: [
            {
              id: "19:chat@thread.v2",
              chatType: "oneOnOne",
              topic: null,
              members: [{ "teams:userId": "user-a", displayName: NAME_MARKER }],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const client = createTeamsChatReadClient({
      getAccessToken: async () => "graph-token",
      fetchImpl,
    });
    const spies = captureConsole();

    await syncTeamsChatRead(
      {
        id: connection.id,
        providerUserId: connection.providerUserId,
        createdAt: connection.createdAt,
      },
      client,
      { logger, sleep: vi.fn() },
    );

    const logged = allLoggedText(spies);
    expect(logged).not.toContain(TEXT_MARKER);
    expect(logged).not.toContain(NAME_MARKER);
    spies.info.mockRestore();
    spies.warn.mockRestore();
    spies.error.mockRestore();
  });
});
