import { beforeEach, describe, expect, it, vi } from "vitest";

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
import { cleanChatReadMembership } from "./membership-cleanup";

const logger = createTestLogger();

function slackFetch(channels: Array<Record<string, unknown>>) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify({ ok: true, channels }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  ) as unknown as typeof fetch;
}

describe("cleanChatReadMembership", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(async () => {
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;

    for (const [id, token] of [
      ["conn-a", "token-a"],
      ["conn-expired", null],
    ] as const) {
      await prisma.chatReadConnection.create({
        data: {
          id,
          provider: "SLACK",
          workspaceId: "T1",
          emailAccountId: `acct-${id}`,
          scopes: "x",
          accessToken: token,
        },
      });
    }
    for (const [connectionId, providerConversationId] of [
      ["conn-a", "C_MEMBER"],
      ["conn-a", "C_NOT_MEMBER"],
      ["conn-expired", "C_ANY"],
    ]) {
      const conversation = await prisma.chatReadConversation.create({
        data: {
          connectionId,
          providerConversationId,
          kind: "CHANNEL",
          participantIds: [],
        },
      });
      await prisma.chatReadMessage.create({
        data: {
          connectionId,
          conversationId: conversation.id,
          providerMessageId: `ts-${providerConversationId}`,
          sentAt: new Date(),
          text: "fixture",
        },
      });
    }
  });

  const run = (dryRun: boolean, afterConnectionId?: string) =>
    cleanChatReadMembership({
      dryRun,
      afterConnectionId,
      logger,
      fetchImpl: slackFetch([
        { id: "C_MEMBER", is_member: true },
        { id: "C_NOT_MEMBER", is_member: false },
      ]),
    });

  it("dry run reports counts and changes nothing", async () => {
    const counts = await run(true);

    expect(counts).toMatchObject({
      connections: 2,
      expiredConnections: 1,
      conversations: 2,
      messages: 2,
    });
    expect(prisma.__store.chatReadConversation).toHaveLength(3);
    expect(prisma.__store.chatReadMessage).toHaveLength(3);
  });

  it("removes only non-members' rows, and an expired connection's rows", async () => {
    await run(false);

    expect(
      prisma.__store.chatReadConversation.map(
        (row) => row.providerConversationId,
      ),
    ).toEqual(["C_MEMBER"]);
    expect(prisma.__store.chatReadMessage).toHaveLength(1);
  });

  it("resumes after the last finished connection", async () => {
    const counts = await run(false, "conn-a");

    expect(counts.connections).toBe(1);
    expect(
      prisma.__store.chatReadConversation.map(
        (row) => row.providerConversationId,
      ),
    ).toEqual(["C_MEMBER", "C_NOT_MEMBER"]);
  });
});
