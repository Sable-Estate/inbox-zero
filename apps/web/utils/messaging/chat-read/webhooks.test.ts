import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

vi.mock("./sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sync")>();
  return {
    ...actual,
    ingestLiveChatMessage: vi.fn(async () => ({ stored: true })),
  };
});

import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import type { TeamsChatReadClient } from "./teams-client";
import {
  chatIdFromResource,
  handleChatReadSlackEvent,
  handleTeamsChatNotification,
  subscriptionNeedsRenewal,
} from "./webhooks";
import { ingestLiveChatMessage } from "./sync";

const SIGNING_SECRET = "test-signing-secret";
const CLIENT_STATE_SECRET = "test-notification-secret";

function sign(body: string, timestamp: string, secret = SIGNING_SECRET) {
  return `v0=${crypto.createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

function slackAnswer(body: Record<string, unknown>, status = 200) {
  return vi.fn(
    async () => new Response(JSON.stringify(body), { status }),
  ) as unknown as typeof fetch;
}

/** Routes by Slack method, so a test can serve `users.info` and `conversations.info` differently. */
function methodFetch(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: string) => {
    const method = String(input).split("/api/")[1];
    calls.push(method);
    const route = routes[method];
    return (
      route?.() ??
      new Response(JSON.stringify({ ok: false, error: "unknown_method" }), {
        status: 200,
      })
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function slackRequest(
  body: string,
  overrides: {
    timestamp?: string;
    signature?: string;
    fetchImpl?: typeof fetch;
  } = {},
) {
  const timestamp =
    overrides.timestamp ?? String(Math.floor(Date.now() / 1000));
  return {
    rawBody: body,
    timestamp,
    signature: overrides.signature ?? sign(body, timestamp),
    signingSecret: SIGNING_SECRET,
    logger: createTestLogger(),
    fetchImpl:
      overrides.fetchImpl ??
      slackAnswer({ ok: false, error: "channel_not_found" }),
  };
}

function eventCallback(
  event: Record<string, unknown>,
  teamId = "T_CONNECTED",
  authorizedUserIds: string[] = [],
) {
  return JSON.stringify({
    type: "event_callback",
    team_id: teamId,
    authorizations: authorizedUserIds.map((user_id) => ({
      team_id: teamId,
      user_id,
    })),
    event,
  });
}

async function connectPerson(
  prisma: MemoryChatReadPrisma,
  providerUserId: string,
) {
  const connection = await prisma.chatReadConnection.create({
    data: {
      provider: "SLACK",
      workspaceId: "T_CONNECTED",
      emailAccountId: `account-${providerUserId}`,
      providerUserId,
      scopes: "channels:history",
      accessToken: "xoxp-test",
      isConnected: true,
    },
  });
  return connection.id as string;
}

async function storeConversation(
  prisma: MemoryChatReadPrisma,
  connectionId: string,
  providerConversationId: string,
  participantIds: string[],
) {
  const conversation = await prisma.chatReadConversation.create({
    data: {
      connectionId,
      providerConversationId,
      kind: "CHANNEL",
      participantIds,
    },
  });
  return conversation.id as string;
}

const storedTo = () =>
  vi
    .mocked(ingestLiveChatMessage)
    .mock.calls.map((call) => call[0].connectionId);

describe("handleChatReadSlackEvent", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  it("refuses a forged signature with 401 and reads nothing", async () => {
    const body = eventCallback({
      type: "message",
      channel: "C1",
      ts: "1.1",
      text: "hi",
    });
    const findMany = vi.spyOn(prisma.chatReadConnection, "findMany");

    const result = await handleChatReadSlackEvent(
      slackRequest(body, { signature: `v0=${"0".repeat(64)}` }),
    );

    expect(result.status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("refuses a signature computed with a different secret", async () => {
    const body = eventCallback({
      type: "message",
      channel: "C1",
      ts: "1.1",
      text: "hi",
    });
    const timestamp = String(Math.floor(Date.now() / 1000));

    const result = await handleChatReadSlackEvent(
      slackRequest(body, {
        timestamp,
        signature: sign(body, timestamp, "wrong-secret"),
      }),
    );

    expect(result.status).toBe(401);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("refuses a stale timestamp before checking anything else", async () => {
    const body = eventCallback({
      type: "message",
      channel: "C1",
      ts: "1.1",
      text: "hi",
    });
    const timestamp = String(Math.floor(Date.now() / 1000) - 60 * 11);

    const result = await handleChatReadSlackEvent(
      slackRequest(body, { timestamp }),
    );

    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: "stale_timestamp" });
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("answers url_verification with the challenge", async () => {
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "3eZbrw1aB",
    });

    const result = await handleChatReadSlackEvent(slackRequest(body));

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ challenge: "3eZbrw1aB" });
  });

  it("ignores an event from a workspace with no read connection", async () => {
    const body = eventCallback(
      { type: "message", channel: "C1", ts: "1.1", text: "hi" },
      "T_UNKNOWN",
    );

    const result = await handleChatReadSlackEvent(slackRequest(body));

    expect(result.status).toBe(200);
    expect(result).toHaveProperty("ignored", "no_read_connection");
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("stores a live message for a connected workspace", async () => {
    await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_CONNECTED",
        emailAccountId: "account-1",
        scopes: "channels:history",
        providerUserId: "U1",
        accessToken: "xoxp-test",
        isConnected: true,
      },
    });

    const body = eventCallback(
      {
        type: "message",
        channel: "C123",
        ts: "1700000000.000100",
        thread_ts: "1700000000.000100",
        user: "U9",
        text: "fixture message",
      },
      "T_CONNECTED",
      ["U1"],
    );

    const result = await handleChatReadSlackEvent(slackRequest(body));

    expect(result.status).toBe(200);
    expect(ingestLiveChatMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ingestLiveChatMessage).mock.calls[0][0]).toMatchObject({
      providerConversationId: "C123",
      message: {
        providerMessageId: "1700000000.000100",
        senderId: "U9",
        text: "fixture message",
        threadId: null,
      },
      kind: "CHANNEL",
    });
  });

  it("resolves a live sender's name from this connection's own stored history, with no users.info call", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_CONNECTED",
        emailAccountId: "account-1",
        scopes: "channels:history",
        providerUserId: "U1",
        accessToken: "xoxp-test",
        isConnected: true,
      },
    });
    const conversation = await prisma.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "C123",
        kind: "CHANNEL",
        participantIds: ["U1", "U9"],
      },
    });
    await prisma.chatReadMessage.create({
      data: {
        connectionId: connection.id,
        conversationId: conversation.id,
        providerMessageId: "1699999999.000001",
        senderId: "U9",
        senderName: "Already Known",
        sentAt: new Date(),
        text: "earlier message",
      },
    });
    const { fetchImpl, calls } = methodFetch({});

    const body = eventCallback(
      {
        type: "message",
        channel: "C123",
        ts: "1700000000.000100",
        user: "U9",
        text: "fixture message",
      },
      "T_CONNECTED",
      ["U1"],
    );
    const result = await handleChatReadSlackEvent(
      slackRequest(body, { fetchImpl }),
    );

    expect(result.status).toBe(200);
    expect(vi.mocked(ingestLiveChatMessage).mock.calls[0][0]).toMatchObject({
      message: { senderName: "Already Known" },
    });
    expect(calls).not.toContain("users.info");
  });

  it("falls back to one users.info call when this connection has no stored name for the sender", async () => {
    await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_CONNECTED",
        emailAccountId: "account-1",
        scopes: "channels:history",
        providerUserId: "U1",
        accessToken: "xoxp-test",
        isConnected: true,
      },
    });
    const { fetchImpl, calls } = methodFetch({
      "users.info": () =>
        new Response(
          JSON.stringify({ ok: true, user: { real_name: "Fresh Lookup" } }),
          { status: 200 },
        ),
    });

    const body = eventCallback(
      {
        type: "message",
        channel: "C123",
        ts: "1700000000.000100",
        user: "U9",
        text: "fixture message",
      },
      "T_CONNECTED",
      ["U1"],
    );
    const result = await handleChatReadSlackEvent(
      slackRequest(body, { fetchImpl }),
    );

    expect(result.status).toBe(200);
    expect(vi.mocked(ingestLiveChatMessage).mock.calls[0][0]).toMatchObject({
      message: { senderName: "Fresh Lookup" },
    });
    expect(calls.filter((call) => call === "users.info")).toHaveLength(1);
  });

  it("does not store a direct message between A and B for colleague C", async () => {
    const [a, b, c] = [
      await connectPerson(prisma, "UA"),
      await connectPerson(prisma, "UB"),
      await connectPerson(prisma, "UC"),
    ];
    await storeConversation(prisma, c, "C_OTHER", ["UC"]);

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback(
          {
            type: "message",
            channel: "D1",
            channel_type: "im",
            ts: "1.1",
            user: "UA",
            text: "hi",
          },
          "T_CONNECTED",
          ["UA", "UB"],
        ),
      ),
    );

    expect(storedTo().sort()).toEqual([a, b].sort());
    expect(storedTo()).not.toContain(c);
  });

  it("reaches the members of a private channel only", async () => {
    const [a, b] = [
      await connectPerson(prisma, "UA"),
      await connectPerson(prisma, "UB"),
      await connectPerson(prisma, "UC"),
    ];
    await storeConversation(prisma, a, "G1", ["UA", "UB"]);
    await storeConversation(prisma, b, "G1", ["UA", "UB"]);

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          channel: "G1",
          ts: "1.1",
          user: "UA",
          text: "x",
        }),
      ),
    );

    expect(storedTo().sort()).toEqual([a, b].sort());
  });

  it("gives a person who left a channel no new messages", async () => {
    const a = await connectPerson(prisma, "UA");
    await storeConversation(prisma, a, "C9", ["UA", "UB"]);

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "member_left_channel",
          channel: "C9",
          user: "UA",
        }),
      ),
    );
    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          channel: "C9",
          ts: "2.2",
          user: "UB",
          text: "later",
        }),
      ),
    );

    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("starts storing for a person who joins a channel", async () => {
    const a = await connectPerson(prisma, "UA");
    await storeConversation(prisma, a, "C9", ["UB"]);

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "member_joined_channel",
          channel: "C9",
          user: "UA",
        }),
      ),
    );
    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          channel: "C9",
          ts: "2.2",
          user: "UB",
          text: "hi",
        }),
      ),
    );

    expect(storedTo()).toEqual([a]);
  });

  it("stores nothing when membership is unknown", async () => {
    await connectPerson(prisma, "UA");

    const result = await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          channel: "C_NEW",
          ts: "1.1",
          user: "UB",
          text: "x",
        }),
      ),
    );

    expect(result.status).toBe(200);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("updates the stored text on an edit, only for people who hold the message", async () => {
    const a = await connectPerson(prisma, "UA");
    const c = await connectPerson(prisma, "UC");
    const conversationId = await storeConversation(prisma, a, "C1", ["UA"]);
    await prisma.chatReadMessage.create({
      data: {
        connectionId: a,
        conversationId,
        providerMessageId: "5.5",
        sentAt: new Date(),
        text: "old",
      },
    });

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          message: { ts: "5.5", text: "new" },
        }),
      ),
    );

    expect(prisma.__store.chatReadMessage).toHaveLength(1);
    expect(prisma.__store.chatReadMessage[0].text).toBe("new");
    expect(prisma.__store.chatReadMessage[0].connectionId).toBe(a);
    expect(
      prisma.__store.chatReadMessage.some((row) => row.connectionId === c),
    ).toBe(false);
  });

  it("after an edit C has no row", async () => {
    const a = await connectPerson(prisma, "UA");
    const c = await connectPerson(prisma, "UC");
    const conversationId = await storeConversation(prisma, a, "C1", ["UA"]);
    await prisma.chatReadMessage.create({
      data: {
        connectionId: a,
        conversationId,
        providerMessageId: "5.5",
        sentAt: new Date(),
        text: "old",
      },
    });

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          message: { ts: "5.5", text: "new" },
        }),
      ),
    );

    expect(
      prisma.__store.chatReadMessage.filter((row) => row.connectionId === c),
    ).toEqual([]);
    expect(prisma.__store.chatReadConversation).toHaveLength(1);
  });

  it("keeps the stored text when the person left before an edit", async () => {
    const a = await connectPerson(prisma, "UA");
    const conversationId = await storeConversation(prisma, a, "C1", ["UB"]);
    await prisma.chatReadMessage.create({
      data: {
        connectionId: a,
        conversationId,
        providerMessageId: "5.5",
        sentAt: new Date(),
        text: "old",
      },
    });

    const result = await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          message: { ts: "5.5", text: "new" },
        }),
      ),
    );

    expect(result.body).toEqual({ ok: true, updated: 0 });
    expect(prisma.__store.chatReadMessage[0].text).toBe("old");
  });

  it("keeps the stored text when edit membership is unknown", async () => {
    const a = await connectPerson(prisma, "UA");
    const conversationId = await storeConversation(prisma, a, "G1", ["UB"]);
    await prisma.chatReadMessage.create({
      data: {
        connectionId: a,
        conversationId,
        providerMessageId: "5.5",
        sentAt: new Date(),
        text: "old",
      },
    });

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_changed",
          channel: "G1",
          message: { ts: "5.5", text: "new" },
        }),
      ),
    );

    expect(prisma.__store.chatReadMessage[0].text).toBe("old");
  });

  it("keeps the stored text when an edit carries none", async () => {
    const a = await connectPerson(prisma, "UA");
    const conversationId = await storeConversation(prisma, a, "C1", ["UA"]);
    await prisma.chatReadMessage.create({
      data: {
        connectionId: a,
        conversationId,
        providerMessageId: "5.5",
        sentAt: new Date(),
        text: "kept",
      },
    });

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          message: { ts: "5.5" },
        }),
      ),
    );

    expect(prisma.__store.chatReadMessage[0].text).toBe("kept");
  });

  it("gives an older row without the owner's id the next live message", async () => {
    const a = await connectPerson(prisma, "UA");
    await storeConversation(prisma, a, "G1", ["UB"]);

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          channel: "G1",
          ts: "3.3",
          user: "UB",
          text: "hi",
        }),
        { fetchImpl: slackAnswer({ ok: true, channel: { is_member: true } }) },
      ),
    );

    expect(storedTo()).toEqual([a]);
    expect(prisma.__store.chatReadConversation[0].participantIds).toContain(
      "UA",
    );
  });

  it("stores nothing and keeps nothing when Slack does not answer", async () => {
    const a = await connectPerson(prisma, "UA");
    await storeConversation(prisma, a, "G1", ["UB"]);

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          channel: "G1",
          ts: "3.3",
          user: "UB",
          text: "hi",
        }),
        { fetchImpl: slackAnswer({}, 500) },
      ),
    );

    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
    expect(prisma.__store.chatReadConversation[0].participantIds).toEqual([
      "UB",
    ]);
  });

  it("member_joined_channel with no stored conversation adds the person's own row only", async () => {
    const a = await connectPerson(prisma, "UA");
    await connectPerson(prisma, "UB");

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "member_joined_channel",
          channel: "C_NEW",
          user: "UA",
        }),
      ),
    );

    expect(prisma.__store.chatReadConversation).toHaveLength(1);
    expect(prisma.__store.chatReadConversation[0]).toMatchObject({
      connectionId: a,
      providerConversationId: "C_NEW",
      participantIds: ["UA"],
    });
  });

  it("removes a deleted message after the person leaves", async () => {
    const a = await connectPerson(prisma, "UA");
    const conversationId = await storeConversation(prisma, a, "C1", ["UB"]);
    await prisma.chatReadMessage.create({
      data: {
        connectionId: a,
        conversationId,
        providerMessageId: "5.5",
        sentAt: new Date(),
        text: "old",
      },
    });

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_deleted",
          channel: "C1",
          deleted_ts: "5.5",
        }),
      ),
    );

    expect(prisma.__store.chatReadMessage).toEqual([]);
  });

  it("removes a deleted message and recounts unread", async () => {
    const a = await connectPerson(prisma, "UA");
    const conversationId = await storeConversation(prisma, a, "C1", ["UA"]);
    for (const ts of ["5.5", "6.6"]) {
      await prisma.chatReadMessage.create({
        data: {
          connectionId: a,
          conversationId,
          providerMessageId: ts,
          sentAt: new Date(),
          text: "t",
        },
      });
    }

    await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_deleted",
          channel: "C1",
          deleted_ts: "5.5",
        }),
      ),
    );

    expect(
      prisma.__store.chatReadMessage.map((row) => row.providerMessageId),
    ).toEqual(["6.6"]);
    expect(prisma.__store.chatReadConversation[0].unreadCount).toBe(1);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });
});

describe("handleTeamsChatNotification", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  /** A fake Teams client: tests have no real Graph credentials to refresh a token with. */
  function fakeClient(
    getChatMessage: (chatId: string, messageId: string) => Promise<unknown>,
  ): TeamsChatReadClient {
    return { getChatMessage } as unknown as TeamsChatReadClient;
  }

  const notify = (
    json: unknown,
    options: {
      queryClientState?: string | null;
      createClient?: Parameters<
        typeof handleTeamsChatNotification
      >[0]["createClient"];
    } = {},
  ) =>
    handleTeamsChatNotification({
      json,
      clientStateSecret: CLIENT_STATE_SECRET,
      queryClientState: options.queryClientState ?? CLIENT_STATE_SECRET,
      logger: createTestLogger(),
      createClient: options.createClient,
    });

  it("echoes the validation token as plain text on a valid handshake", async () => {
    const result = await notify({ validationToken: "01234567-89ab-cdef" });

    expect(result.status).toBe(202);
    expect(result.body).toBe("01234567-89ab-cdef");
    expect(result.contentType).toBe("text/plain");
  });

  it("refuses a handshake without our client state and echoes nothing", async () => {
    const result = await notify(
      { validationToken: "01234567-89ab-cdef" },
      { queryClientState: "wrong-secret" },
    );

    expect(result.status).toBe(404);
    expect(result.body).not.toBe("01234567-89ab-cdef");
  });

  it("refuses a content notification whose clientState does not match", async () => {
    await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });

    const result = await notify({
      value: [
        {
          subscriptionId: "sub-1",
          clientState: "someone-elses-secret",
          resource: "/me/chats('19:thread@thread.v2')/messages",
          resourceData: { id: "message-1" },
        },
      ],
    });

    expect(result.status).toBe(202);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("refuses a notification for a subscription that belongs to nobody", async () => {
    const result = await notify({
      value: [
        {
          subscriptionId: "sub-unknown",
          clientState: CLIENT_STATE_SECRET,
          resource: "/me/chats('19:nope@thread.v2')/messages",
          resourceData: { id: "message-1" },
        },
      ],
    });

    expect(result.status).toBe(202);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
    expect(prisma.__store.chatReadMessage).toHaveLength(0);
  });

  it("fetches the message at once and stores its text, sender and time", async () => {
    await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        providerUserId: "other-id",
        isConnected: true,
      },
    });
    const createClient = vi.fn(async () =>
      fakeClient(async (_chatId, messageId) => ({
        id: messageId,
        createdDateTime: "2026-12-20T09:00:00.000Z",
        from: { user: { id: "sender-id", displayName: "Fixture Person" } },
        body: { content: "<p>hello</p>", contentType: "html" },
        webUrl: `https://teams.microsoft.com/l/message/${messageId}`,
      })),
    );

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Athread%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(ingestLiveChatMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ingestLiveChatMessage).mock.calls[0][0]).toMatchObject({
      providerConversationId: "19:thread@thread.v2",
      message: {
        providerMessageId: "message-1",
        senderId: "sender-id",
        senderName: "Fixture Person",
        text: "hello",
        permalink: "https://teams.microsoft.com/l/message/message-1",
        isRead: false,
      },
    });
  });

  it("stores nothing and flags the conversation when the fetch fails; the next Teams run brings it", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });
    const conversation = await prisma.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "19:thread@thread.v2",
        kind: "DM",
        participantIds: [],
      },
    });
    const createClient = vi.fn(async () =>
      fakeClient(async () => {
        throw new Error("graph_unavailable");
      }),
    );

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Athread%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
    expect(prisma.__store.chatReadMessage).toHaveLength(0);
    expect(
      prisma.__store.chatReadConversation.find(
        (row) => row.id === conversation.id,
      )?.pendingFetch,
    ).toBe(true);
  });

  it("fetches and stores an update the same way as a create", async () => {
    await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });
    const createClient = vi.fn(async () =>
      fakeClient(async (_chatId, messageId) => ({
        id: messageId,
        createdDateTime: "2026-12-20T09:00:00.000Z",
        from: { user: { id: "sender-id", displayName: "Fixture Person" } },
        body: { content: "updated text", contentType: "text" },
      })),
    );

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "updated",
            resource: "/me/chats('19%3Athread%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(vi.mocked(ingestLiveChatMessage).mock.calls[0][0]).toMatchObject({
      message: { providerMessageId: "message-1", text: "updated text" },
    });
  });

  it("removes the stored message on delete and recounts unread, with no fetch needed", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });
    const conversation = await prisma.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "19:thread@thread.v2",
        kind: "DM",
        participantIds: [],
      },
    });
    for (const providerMessageId of ["message-1", "message-2"]) {
      await prisma.chatReadMessage.create({
        data: {
          connectionId: connection.id,
          conversationId: conversation.id,
          providerMessageId,
          sentAt: new Date(),
          text: "held",
        },
      });
    }
    const createClient = vi.fn();

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "deleted",
            resource: "/me/chats('19%3Athread%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(createClient).not.toHaveBeenCalled();
    expect(
      prisma.__store.chatReadMessage.map((row) => row.providerMessageId),
    ).toEqual(["message-2"]);
    expect(
      prisma.__store.chatReadConversation.find(
        (row) => row.id === conversation.id,
      )?.unreadCount,
    ).toBe(1);
  });

  it("rejects a malformed notification body", async () => {
    const result = await notify({ nonsense: true, value: "not-an-array" });
    expect(result.status).toBe(400);
  });

  it("makes no second fetch for a created notification of a message this connection already holds", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });
    const conversation = await prisma.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "19:thread@thread.v2",
        kind: "DM",
        participantIds: [],
      },
    });
    await prisma.chatReadMessage.create({
      data: {
        connectionId: connection.id,
        conversationId: conversation.id,
        providerMessageId: "message-1",
        sentAt: new Date(),
        text: "already stored",
      },
    });
    const getChatMessage = vi.fn();
    const createClient = vi.fn(async () => fakeClient(getChatMessage));

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Athread%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(createClient).not.toHaveBeenCalled();
    expect(getChatMessage).not.toHaveBeenCalled();
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("an updated notification always re-fetches, even for a message this connection already holds", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });
    const conversation = await prisma.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "19:thread@thread.v2",
        kind: "DM",
        participantIds: [],
      },
    });
    await prisma.chatReadMessage.create({
      data: {
        connectionId: connection.id,
        conversationId: conversation.id,
        providerMessageId: "message-1",
        sentAt: new Date(),
        text: "stale text",
      },
    });
    const getChatMessage = vi.fn(
      async (_chatId: string, messageId: string) => ({
        id: messageId,
        createdDateTime: "2026-12-20T09:00:00.000Z",
        from: { user: { id: "sender-id", displayName: "Fixture Person" } },
        body: { content: "edited text", contentType: "text" },
      }),
    );
    const createClient = vi.fn(async () => fakeClient(getChatMessage));

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "updated",
            resource: "/me/chats('19%3Athread%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(getChatMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ingestLiveChatMessage).mock.calls[0][0]).toMatchObject({
      message: { providerMessageId: "message-1", text: "edited text" },
    });
  });

  it("delivers to every connected colleague sharing a chat; one sign-in failing leaves the other whole", async () => {
    const good = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-good",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-good",
        isConnected: true,
      },
    });
    const broken = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-broken",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-broken",
        isConnected: true,
      },
    });
    await prisma.chatReadConversation.create({
      data: {
        connectionId: good.id,
        providerConversationId: "19:shared@thread.v2",
        kind: "GROUP_DM",
        participantIds: [],
      },
    });
    await prisma.chatReadConversation.create({
      data: {
        connectionId: broken.id,
        providerConversationId: "19:shared@thread.v2",
        kind: "GROUP_DM",
        participantIds: [],
      },
    });
    const createClient = vi.fn(async (connection: { id: string }) =>
      connection.id === broken.id
        ? null
        : fakeClient(async (_chatId, messageId) => ({
            id: messageId,
            createdDateTime: "2026-12-20T09:00:00.000Z",
            from: { user: { id: "sender-id", displayName: "Fixture Person" } },
            body: { content: "hello everyone", contentType: "text" },
          })),
    );

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-good",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Ashared%40thread.v2')/messages",
            resourceData: { id: "message-shared" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(storedTo().sort()).toEqual([good.id].sort());
    expect(
      prisma.__store.chatReadConversation.find(
        (row) =>
          row.connectionId === broken.id &&
          row.providerConversationId === "19:shared@thread.v2",
      )?.pendingFetch,
    ).toBe(true);
  });

  it("the same message through two subscriptions is one fetch for each person, counted once", async () => {
    const alice = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-alice",
        scopes: "Chat.Read",
        // The connection's own stored subscription id is whichever chat it
        // subscribed to last — not necessarily this chat's.
        subscriptionId: "sub-alice-some-other-chat",
        accessToken: "token",
        isConnected: true,
      },
    });
    const bob = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-bob",
        scopes: "Chat.Read",
        subscriptionId: "sub-bob-some-other-chat",
        accessToken: "token",
        isConnected: true,
      },
    });
    await prisma.chatReadConversation.create({
      data: {
        connectionId: alice.id,
        providerConversationId: "19:shared@thread.v2",
        kind: "GROUP_DM",
        participantIds: [],
      },
    });
    await prisma.chatReadConversation.create({
      data: {
        connectionId: bob.id,
        providerConversationId: "19:shared@thread.v2",
        kind: "GROUP_DM",
        participantIds: [],
      },
    });
    const getChatMessage = vi.fn(
      async (_chatId: string, messageId: string) => ({
        id: messageId,
        createdDateTime: "2026-12-20T09:00:00.000Z",
        from: { user: { id: "sender-id", displayName: "Fixture Person" } },
        body: { content: "hello everyone", contentType: "text" },
      }),
    );
    const createClient = vi.fn(async () => fakeClient(getChatMessage));

    // Graph sends one notification per subscription: Alice's subscription
    // fires first, then Bob's — both naming the same chat and message, and
    // neither naming a subscription id either connection currently has
    // stored, so each is only found through the chat id.
    await notify(
      {
        value: [
          {
            subscriptionId: "sub-alice-this-chat",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Ashared%40thread.v2')/messages",
            resourceData: { id: "message-shared" },
          },
        ],
      },
      { createClient },
    );
    // `ingestLiveChatMessage` is mocked in this file, so stand in for what it
    // would have written: both Alice and Bob now hold the message.
    for (const connection of [alice, bob]) {
      await prisma.chatReadMessage.create({
        data: {
          connectionId: connection.id,
          conversationId: prisma.__store.chatReadConversation.find(
            (row) => row.connectionId === connection.id,
          )?.id,
          providerMessageId: "message-shared",
          sentAt: new Date(),
          text: "hello everyone",
        },
      });
    }
    await notify(
      {
        value: [
          {
            subscriptionId: "sub-bob-this-chat",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Ashared%40thread.v2')/messages",
            resourceData: { id: "message-shared" },
          },
        ],
      },
      { createClient },
    );

    // One fetch per person, not two: by the time Bob's notification arrives,
    // Alice's chat id lookup already found her connection too, but she
    // already held the message so hers was skipped.
    expect(getChatMessage).toHaveBeenCalledTimes(2);
    expect(storedTo().sort()).toEqual([alice.id, bob.id].sort());
    expect(storedTo()).toHaveLength(2);
  });

  it("a notification whose subscription id is stored reaches that connection even for a chat it has no row for yet", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });
    const createClient = vi.fn(async () =>
      fakeClient(async (_chatId, messageId) => ({
        id: messageId,
        createdDateTime: "2026-12-20T09:00:00.000Z",
        from: { user: { id: "sender-id", displayName: "Fixture Person" } },
        body: { content: "first ever message", contentType: "text" },
      })),
    );

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Abrand-new%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(storedTo()).toEqual([connection.id]);
  });

  it("a fetch that fails for a chat with no stored row yet still creates one, flagged pendingFetch, so the message is not lost", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        isConnected: true,
      },
    });
    const createClient = vi.fn(async () =>
      fakeClient(async () => {
        throw new Error("graph_unavailable");
      }),
    );

    const result = await notify(
      {
        value: [
          {
            subscriptionId: "sub-1",
            clientState: CLIENT_STATE_SECRET,
            changeType: "created",
            resource: "/me/chats('19%3Abrand-new%40thread.v2')/messages",
            resourceData: { id: "message-1" },
          },
        ],
      },
      { createClient },
    );

    expect(result.status).toBe(202);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
    expect(prisma.__store.chatReadMessage).toHaveLength(0);
    const row = prisma.__store.chatReadConversation.find(
      (candidate) =>
        candidate.connectionId === connection.id &&
        candidate.providerConversationId === "19:brand-new@thread.v2",
    );
    expect(row).toMatchObject({ pendingFetch: true, kind: "DM" });
  });
});

describe("chatIdFromResource", () => {
  it("reads both Graph resource spellings", () => {
    expect(chatIdFromResource("/me/chats('19:abc@thread.v2')/messages")).toBe(
      "19:abc@thread.v2",
    );
    expect(chatIdFromResource("/me/chats/19%3Aabc%40thread.v2/messages")).toBe(
      "19:abc@thread.v2",
    );
    expect(chatIdFromResource("/me/messages")).toBeNull();
  });
});

describe("subscriptionNeedsRenewal", () => {
  it("renews inside the window and treats a missing expiry as lapsed", () => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    const window = 10 * 60_000;

    expect(subscriptionNeedsRenewal(null, window, now)).toBe(true);
    expect(
      subscriptionNeedsRenewal(new Date(now + 5 * 60_000), window, now),
    ).toBe(true);
    expect(
      subscriptionNeedsRenewal(new Date(now + 30 * 60_000), window, now),
    ).toBe(false);
  });
});
