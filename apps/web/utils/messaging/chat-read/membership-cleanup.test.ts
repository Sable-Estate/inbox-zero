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
import {
  cleanChatReadMembership,
  parseMembershipCleanupArgs,
} from "./membership-cleanup";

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
      expect(counts.skippedConnectionIds).toEqual(["conn-x"]);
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
      expect(counts.skippedConnectionIds).toEqual(["conn-x"]);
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

describe("cleanChatReadMembership resume and owner ids", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  async function seed(id: string, token: string, participantIds: string[]) {
    await prisma.chatReadConnection.create({
      data: {
        id,
        provider: "SLACK",
        workspaceId: "T1",
        emailAccountId: `acct-${id}`,
        providerUserId: `U_${id}`,
        scopes: "x",
        accessToken: token,
      },
    });
    await prisma.chatReadConversation.create({
      data: {
        connectionId: id,
        providerConversationId: "C1",
        kind: "CHANNEL",
        participantIds,
      },
    });
  }

  const fetchByToken = (failing: string) =>
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("Authorization");
      if (auth === `Bearer ${failing}`) {
        return new Response("{}", { status: 500 });
      }
      return new Response(
        JSON.stringify({ ok: true, channels: [{ id: "C1", is_member: true }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

  it("A, B fails, C: reports B and a resumed run retries B", async () => {
    await seed("conn-a", "token-a", []);
    await seed("conn-b", "token-b", []);
    await seed("conn-c", "token-c", []);
    const run = (afterConnectionId: string | null, failing: string) =>
      cleanChatReadMembership({
        dryRun: false,
        afterConnectionId,
        logger,
        fetchImpl: fetchByToken(failing),
        sleep: async () => {},
      });

    const first = await run(null, "token-b");
    expect(first.skippedConnectionIds).toEqual(["conn-b"]);
    expect(first.connections).toBe(2);
    expect(first.lastConnectionId).toBe("conn-a");

    const second = await run(first.lastConnectionId, "none");
    expect(second.skippedConnectionIds).toEqual([]);
    expect(second.connections).toBe(2);
    expect(
      prisma.__store.chatReadConversation.find(
        (row) => row.connectionId === "conn-b",
      )?.participantIds,
    ).toEqual(["U_conn-b"]);
  });

  it("adds the owner's id only where Slack confirms membership, and not on a dry run", async () => {
    await seed("conn-a", "token-a", ["U_other"]);
    const options = {
      logger,
      fetchImpl: fetchByToken("none"),
      sleep: async () => {},
    };

    const dry = await cleanChatReadMembership({ dryRun: true, ...options });
    expect(dry.ownerIdsAdded).toBe(1);
    expect(prisma.__store.chatReadConversation[0].participantIds).toEqual([
      "U_other",
    ]);

    await cleanChatReadMembership({ dryRun: false, ...options });
    expect(prisma.__store.chatReadConversation[0].participantIds).toEqual([
      "U_other",
      "U_conn-a",
    ]);
  });
});

describe("parseMembershipCleanupArgs", () => {
  it("refuses --after without a value with a usage line", () => {
    expect(parseMembershipCleanupArgs(["--after"])).toEqual({
      usage: expect.stringContaining("Usage:"),
    });
    expect(parseMembershipCleanupArgs(["--after", "--dry-run"])).toHaveProperty(
      "usage",
    );
  });

  it("reads --after and --dry-run", () => {
    expect(parseMembershipCleanupArgs(["--dry-run", "--after", "c1"])).toEqual({
      dryRun: true,
      afterConnectionId: "c1",
    });
    expect(parseMembershipCleanupArgs([])).toEqual({
      dryRun: false,
      afterConnectionId: null,
    });
  });
});
