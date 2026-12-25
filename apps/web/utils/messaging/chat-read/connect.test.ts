import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

vi.mock("./config", () => ({
  getTeamsChatReadConfig: () => ({
    clientId: "client-id",
    clientSecret: "client-secret",
    notificationSecret: "notification-secret",
  }),
  chatReadTeamsNotificationUrl: () =>
    "https://example.com/api/chat-read/teams/notifications",
}));

vi.mock("./teams-token", () => ({
  createTeamsClientForConnection: vi.fn(),
}));

import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import { maintainTeamsChatRead } from "./connect";
import { createTeamsClientForConnection } from "./teams-token";

describe("maintainTeamsChatRead picking up a pendingFetch conversation", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  it("re-syncs a connection a failed webhook fetch flagged, storing the message that was missed and clearing the mark", async () => {
    // Well inside the renewal window, so only the pendingFetch flag — not a
    // lapsed subscription — is why this connection gets polled.
    const notLapsed = new Date(Date.now() + 30 * 60_000);
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        subscriptionExpiresAt: notLapsed,
        isConnected: true,
      },
    });
    const conversation = await prisma.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "19:thread@thread.v2",
        kind: "DM",
        participantIds: [],
        pendingFetch: true,
      },
    });

    const fakeClient = {
      listChats: async () => ({
        items: [
          {
            id: "19:thread@thread.v2",
            chatType: "oneOnOne",
            topic: "Fixture chat",
            members: [{ "teams:userId": "sender-id" }],
            webUrl:
              "https://teams.microsoft.com/l/chat/19%3Athread%40thread.v2/0",
          },
        ],
        nextLink: null,
      }),
      listChatMessages: async () => ({
        items: [
          {
            id: "message-1",
            createdDateTime: new Date().toISOString(),
            from: { user: { id: "sender-id", displayName: "Fixture Person" } },
            body: {
              content: "the message a failed fetch missed",
              contentType: "text",
            },
          },
        ],
        nextLink: null,
      }),
    };
    vi.mocked(createTeamsClientForConnection).mockResolvedValue(
      fakeClient as unknown as Awaited<
        ReturnType<typeof createTeamsClientForConnection>
      >,
    );

    const result = await maintainTeamsChatRead({
      logger: createTestLogger(),
      now: Date.now(),
    });

    expect(result).toEqual({ renewed: 0, polled: 1 });
    expect(prisma.__store.chatReadMessage.map((row) => row.text)).toEqual([
      "the message a failed fetch missed",
    ]);
    expect(
      prisma.__store.chatReadConversation.find(
        (row) => row.id === conversation.id,
      )?.pendingFetch,
    ).toBe(false);
  });

  it("clears the mark of a chat the person has left, so it isn't read for ever", async () => {
    const connection = await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        subscriptionExpiresAt: new Date(Date.now() + 30 * 60_000),
        isConnected: true,
      },
    });
    await prisma.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "19:left@thread.v2",
        kind: "DM",
        participantIds: [],
        pendingFetch: true,
      },
    });
    vi.mocked(createTeamsClientForConnection).mockResolvedValue({
      listChats: async () => ({ items: [], nextLink: null }),
    } as unknown as Awaited<ReturnType<typeof createTeamsClientForConnection>>);

    const run = () =>
      maintainTeamsChatRead({ logger: createTestLogger(), now: Date.now() });

    expect(await run()).toEqual({ renewed: 0, polled: 1 });
    expect(await run()).toEqual({ renewed: 0, polled: 0 });
  });

  it("polls nothing when no subscription has lapsed and nothing is flagged", async () => {
    const notLapsed = new Date(Date.now() + 30 * 60_000);
    await prisma.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        subscriptionId: "sub-1",
        subscriptionExpiresAt: notLapsed,
        isConnected: true,
      },
    });

    const result = await maintainTeamsChatRead({
      logger: createTestLogger(),
      now: Date.now(),
    });

    expect(result).toEqual({ renewed: 0, polled: 0 });
    expect(createTeamsClientForConnection).not.toHaveBeenCalled();
  });
});
