import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/middleware", () => ({
  withEmailAccount:
    (_name: string, handler: (request: any, ctx: any) => Promise<Response>) =>
    (request: NextRequest, ctx: any) =>
      handler(
        Object.assign(request, {
          auth: { emailAccountId: "email-account-1", userId: "user-1" },
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        }),
        ctx,
      ),
}));

vi.mock("@/utils/messaging/chat-read/store", () => ({
  listChatMessages: vi.fn(),
  findRememberedSenderNames: vi.fn().mockResolvedValue({}),
}));

import { listChatMessages } from "@/utils/messaging/chat-read/store";
import { GET } from "./route";

function createRequest(query = "") {
  return new NextRequest(
    `http://localhost/api/chat-read/conversations/conv-1${query}`,
  );
}

function routeContext() {
  return { params: Promise.resolve({ conversationId: "conv-1" }) };
}

describe("GET /api/chat-read/conversations/[conversationId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes limit and before through to the store", async () => {
    vi.mocked(listChatMessages).mockResolvedValue({
      conversation: null,
      messages: [],
      hasMore: false,
      nextBefore: null,
    });

    await GET(
      createRequest(
        "?limit=25&before=2026-12-20T09%3A00%3A00.000Z&beforeId=msg-1",
      ),
      routeContext(),
    );

    expect(listChatMessages).toHaveBeenCalledWith({
      emailAccountId: "email-account-1",
      conversationId: "conv-1",
      limit: 25,
      before: { sentAt: new Date("2026-12-20T09:00:00.000Z"), id: "msg-1" },
    });
  });

  it("builds the Slack openUrl from the workspace and channel ids, and adds hasMore/position", async () => {
    vi.mocked(listChatMessages).mockResolvedValue({
      conversation: {
        id: "conv-1",
        provider: "SLACK",
        workspaceId: "T_FIXTURE",
        workspaceName: "Fixture",
        providerConversationId: "C_FIXTURE",
        name: "general",
        kind: "CHANNEL",
        lastMessageAt: new Date("2026-12-20T09:00:00Z"),
        unreadCount: 2,
        syncError: null,
        webUrl: null,
      },
      messages: [],
      hasMore: true,
      nextBefore: { sentAt: new Date("2026-12-20T09:00:00Z"), id: "msg-1" },
    });

    const response = await GET(createRequest(), routeContext());
    const body = await response.json();

    expect(body.conversation.openUrl).toBe(
      "https://app.slack.com/client/T_FIXTURE/C_FIXTURE",
    );
    expect(body.hasMore).toBe(true);
    expect(body.position).toEqual({
      sentAt: "2026-12-20T09:00:00.000Z",
      id: "msg-1",
    });
  });

  it("uses Teams' own webUrl, or null when Graph gave none", async () => {
    vi.mocked(listChatMessages).mockResolvedValue({
      conversation: {
        id: "conv-2",
        provider: "TEAMS",
        workspaceId: "tenant-1",
        workspaceName: "contoso.com",
        providerConversationId: "19:chat@thread.v2",
        name: null,
        kind: "DM",
        lastMessageAt: null,
        unreadCount: 0,
        syncError: null,
        webUrl: "https://teams.microsoft.com/l/chat/19%3Achat%40thread.v2/0",
      },
      messages: [],
      hasMore: false,
      nextBefore: null,
    });

    const response = await GET(createRequest(), routeContext());
    const body = await response.json();

    expect(body.conversation.openUrl).toBe(
      "https://teams.microsoft.com/l/chat/19%3Achat%40thread.v2/0",
    );
  });

  it("rejects a before cursor with an unparseable date", async () => {
    const response = await GET(
      createRequest("?before=not-a-date&beforeId=msg-1"),
      routeContext(),
    );

    expect(response.status).toBe(400);
    expect(listChatMessages).not.toHaveBeenCalled();
  });

  it("rejects a before cursor missing its beforeId", async () => {
    const response = await GET(
      createRequest("?before=2026-12-20T09%3A00%3A00.000Z"),
      routeContext(),
    );

    expect(response.status).toBe(400);
    expect(listChatMessages).not.toHaveBeenCalled();
  });

  it("rejects a beforeId with no before", async () => {
    const response = await GET(
      createRequest("?beforeId=msg-1"),
      routeContext(),
    );

    expect(response.status).toBe(400);
    expect(listChatMessages).not.toHaveBeenCalled();
  });

  it("treats no cursor at all as a valid request for the newest page", async () => {
    vi.mocked(listChatMessages).mockResolvedValue({
      conversation: null,
      messages: [],
      hasMore: false,
      nextBefore: null,
    });

    const response = await GET(createRequest(), routeContext());

    expect(response.status).toBe(200);
    expect(listChatMessages).toHaveBeenCalledWith({
      emailAccountId: "email-account-1",
      conversationId: "conv-1",
    });
  });

  it("gives another account's conversation id nothing", async () => {
    vi.mocked(listChatMessages).mockResolvedValue({
      conversation: null,
      messages: [],
      hasMore: false,
      nextBefore: null,
    });

    const response = await GET(createRequest(), routeContext());
    const body = await response.json();

    expect(body.conversation).toBeNull();
    expect(body.messages).toEqual([]);
  });
});
