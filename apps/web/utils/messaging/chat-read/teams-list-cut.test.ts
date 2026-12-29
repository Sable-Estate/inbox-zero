import { describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));
// One chat per page makes the page limit (200 pages) reachable in a test.
vi.mock("./constants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./constants")>()),
  TEAMS_PAGE_SIZE: 1,
}));

import { createTestLogger } from "@/__tests__/helpers";
import { createMemoryChatReadPrisma } from "@/__tests__/helpers/memory-chat-read-prisma";
import { syncTeamsChatRead } from "./sync";
import { createTeamsChatReadClient } from "./teams-client";

describe("a chat list cut by the page limit", () => {
  it("removes nothing, because the list is not the whole list", async () => {
    const db = createMemoryChatReadPrisma();
    prismaMock.current = db;
    const connection = await db.chatReadConnection.create({
      data: {
        provider: "TEAMS",
        workspaceId: "tenant-1",
        emailAccountId: "account-1",
        scopes: "Chat.Read",
        accessToken: "token",
        isConnected: true,
      },
    });
    await db.chatReadConversation.create({
      data: {
        connectionId: connection.id,
        providerConversationId: "19:stored@thread.v2",
        kind: "DM",
        participantIds: [],
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    let page = 0;
    const fetchImpl = vi.fn(async (input: string) => {
      if (String(input).includes("/messages"))
        return Response.json({ value: [] });
      page += 1;
      return Response.json({
        value: [
          { id: `19:p${page}@thread.v2`, chatType: "oneOnOne", members: [] },
        ],
        "@odata.nextLink": `https://graph.microsoft.com/v1.0/me/chats?page=${page + 1}`,
      });
    }) as unknown as typeof fetch;
    const client = createTeamsChatReadClient({
      getAccessToken: async () => "token",
      fetchImpl,
    });

    await syncTeamsChatRead(
      { id: connection.id, createdAt: connection.createdAt },
      client,
      { logger: createTestLogger() },
    );

    expect(page).toBeGreaterThan(200);
    expect(
      db.__store.chatReadConversation.some(
        (row) => row.providerConversationId === "19:stored@thread.v2",
      ),
    ).toBe(true);
  });
});
