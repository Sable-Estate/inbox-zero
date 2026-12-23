import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

vi.mock("./sync", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./sync")>();
  return { ...actual, ingestLiveChatMessage: vi.fn(async () => ({ stored: true })) };
});

import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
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

function slackRequest(body: string, overrides: { timestamp?: string; signature?: string } = {}) {
  const timestamp = overrides.timestamp ?? String(Math.floor(Date.now() / 1000));
  return {
    rawBody: body,
    timestamp,
    signature: overrides.signature ?? sign(body, timestamp),
    signingSecret: SIGNING_SECRET,
    logger: createTestLogger(),
  };
}

function eventCallback(event: Record<string, unknown>, teamId = "T_CONNECTED") {
  return JSON.stringify({ type: "event_callback", team_id: teamId, event });
}

describe("handleChatReadSlackEvent", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  it("refuses a forged signature with 401 and reads nothing", async () => {
    const body = eventCallback({ type: "message", channel: "C1", ts: "1.1", text: "hi" });
    const findMany = vi.spyOn(prisma.chatReadConnection, "findMany");

    const result = await handleChatReadSlackEvent(
      slackRequest(body, { signature: `v0=${"0".repeat(64)}` }),
    );

    expect(result.status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("refuses a signature computed with a different secret", async () => {
    const body = eventCallback({ type: "message", channel: "C1", ts: "1.1", text: "hi" });
    const timestamp = String(Math.floor(Date.now() / 1000));

    const result = await handleChatReadSlackEvent(
      slackRequest(body, { timestamp, signature: sign(body, timestamp, "wrong-secret") }),
    );

    expect(result.status).toBe(401);
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("refuses a stale timestamp before checking anything else", async () => {
    const body = eventCallback({ type: "message", channel: "C1", ts: "1.1", text: "hi" });
    const timestamp = String(Math.floor(Date.now() / 1000) - 60 * 11);

    const result = await handleChatReadSlackEvent(
      slackRequest(body, { timestamp }),
    );

    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: "stale_timestamp" });
    expect(ingestLiveChatMessage).not.toHaveBeenCalled();
  });

  it("answers url_verification with the challenge", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "3eZbrw1aB" });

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
        accessToken: "xoxp-test",
        isConnected: true,
      },
    });

    const body = eventCallback({
      type: "message",
      channel: "C123",
      ts: "1700000000.000100",
      thread_ts: "1700000000.000100",
      user: "U9",
      text: "fixture message",
    });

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

  it("never forwards a message_deleted event", async () => {
    await prisma.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId: "T_CONNECTED",
        emailAccountId: "account-1",
        scopes: "channels:history",
        accessToken: "xoxp-test",
        isConnected: true,
      },
    });

    const result = await handleChatReadSlackEvent(
      slackRequest(
        eventCallback({
          type: "message",
          subtype: "message_deleted",
          channel: "C123",
          ts: "1700000000.000200",
        }),
      ),
    );

    expect(result.status).toBe(200);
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

  const notify = (json: unknown, queryClientState: string | null = CLIENT_STATE_SECRET) =>
    handleTeamsChatNotification({
      json,
      clientStateSecret: CLIENT_STATE_SECRET,
      queryClientState,
      logger: createTestLogger(),
    });

  it("echoes the validation token as plain text on a valid handshake", async () => {
    const result = await notify({ validationToken: "01234567-89ab-cdef" });

    expect(result.status).toBe(202);
    expect(result.body).toBe("01234567-89ab-cdef");
    expect(result.contentType).toBe("text/plain");
  });

  it("refuses a handshake without our client state and echoes nothing", async () => {
    const result = await notify({ validationToken: "01234567-89ab-cdef" }, "wrong-secret");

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

  it("accepts a notification whose subscription is stored on a live connection", async () => {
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
          clientState: CLIENT_STATE_SECRET,
          resource: "/me/chats('19%3Athread%40thread.v2')/messages",
          resourceData: { id: "message-1" },
        },
      ],
    });

    expect(result.status).toBe(202);
    expect(ingestLiveChatMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ingestLiveChatMessage).mock.calls[0][0]).toMatchObject({
      providerConversationId: "19:thread@thread.v2",
      message: { providerMessageId: "message-1" },
    });
  });

  it("rejects a malformed notification body", async () => {
    const result = await notify({ nonsense: true, value: "not-an-array" });
    expect(result.status).toBe(400);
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
