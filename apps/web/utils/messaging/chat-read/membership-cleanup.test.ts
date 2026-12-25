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

  describe("connections that cannot be checked", () => {
    const seedConnection = async (data: Record<string, unknown>) => {
      await prisma.chatReadConnection.create({
        data: {
          id: "conn-x",
          provider: "SLACK",
          workspaceId: "T1",
          emailAccountId: "acct-x",
          scopes: "x",
          ...data,
        },
      });
      await prisma.chatReadConversation.create({
        data: {
          connectionId: "conn-x",
          providerConversationId: "C_X",
          kind: "CHANNEL",
          participantIds: [],
        },
      });
    };
    const rowsFor = () =>
      prisma.__store.chatReadConversation.filter(
        (row) => row.connectionId === "conn-x",
      );
    const slackJson = (body: Record<string, unknown>, status = 200) =>
      vi.fn(
        async () =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      ) as unknown as typeof fetch;
    const runX = (fetchImpl: typeof fetch) =>
      cleanChatReadMembership({
        dryRun: false,
        afterConnectionId: "conn-a",
        logger,
        fetchImpl,
        sleep: async () => {},
      });

    it("keeps rows when the Slack request throws", async () => {
      await seedConnection({ accessToken: "token-x" });
      const counts = await runX(
        vi.fn(async () => {
          throw new Error("network down");
        }) as unknown as typeof fetch,
      );

      expect(rowsFor()).toHaveLength(1);
      expect(counts.skippedConnections).toBe(1);
    });

    it("keeps rows on a Slack server error", async () => {
      await seedConnection({ accessToken: "token-x" });
      await runX(slackJson({ ok: false, error: "internal_error" }, 500));

      expect(rowsFor()).toHaveLength(1);
    });

    it("keeps rows when the token expired but can be refreshed", async () => {
      await seedConnection({
        accessToken: "token-x",
        refreshToken: "refresh-x",
        expiresAt: new Date(Date.now() - 60_000),
      });
      const counts = await runX(slackJson({ ok: true, channels: [] }));

      expect(rowsFor()).toHaveLength(1);
      expect(counts.skippedConnections).toBe(1);
    });

    it("keeps rows when Slack rejects the token but a refresh token exists", async () => {
      await seedConnection({
        accessToken: "token-x",
        refreshToken: "refresh-x",
      });
      await runX(slackJson({ ok: false, error: "token_expired" }));

      expect(rowsFor()).toHaveLength(1);
    });

    it("removes rows when Slack reports the token revoked and no refresh token exists", async () => {
      await seedConnection({ accessToken: "token-x" });
      const counts = await runX(
        slackJson({ ok: false, error: "token_revoked" }),
      );

      expect(rowsFor()).toHaveLength(0);
      expect(counts.expiredConnections).toBe(2);
    });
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
