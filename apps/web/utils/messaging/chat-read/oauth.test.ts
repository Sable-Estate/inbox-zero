import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.AUTH_SECRET ??= "test-auth-secret-for-chat-read";
  process.env.NEXT_PUBLIC_BASE_URL ??= "http://localhost:3000";
});

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));

import { ChatReadProvider } from "@/generated/prisma/enums";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import {
  buildSlackChatReadAuthUrl,
  buildTeamsChatReadAuthUrl,
  ChatReadOAuthFailure,
  completeSlackChatReadOAuth,
  completeTeamsChatReadOAuth,
  createTeamsPkcePair,
  validateChatReadState,
} from "./oauth";
import {
  MICROSOFT_PERSONAL_TENANT_ID,
  GRAPH_CHAT_READ_REQUESTS,
} from "./teams-client";
import { SLACK_CHAT_READ_METHODS } from "./slack-client";
import { SLACK_CHAT_READ_SCOPES, TEAMS_CHAT_READ_SCOPES } from "./constants";

const logger = createTestLogger();
const REDIRECT_URI = "https://app.test/api/chat-read/slack/callback";

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
      ...init,
    });
}

describe("buildSlackChatReadAuthUrl", () => {
  it("asks for user read scopes only, never the bot's scope parameter", () => {
    const { url } = buildSlackChatReadAuthUrl({
      emailAccountId: "account-1",
      redirectUri: REDIRECT_URI,
      clientId: "slack-client-id",
    });

    const params = new URL(url).searchParams;
    expect(params.get("user_scope")).toBe(SLACK_CHAT_READ_SCOPES.join(","));
    // Sending `scope` too would make Slack issue a bot token as well.
    expect(params.has("scope")).toBe(false);
    expect(params.get("client_id")).toBe("slack-client-id");
    expect(params.get("redirect_uri")).toBe(REDIRECT_URI);
  });

  it("requests read scopes and no write scope", () => {
    expect([...SLACK_CHAT_READ_SCOPES].sort()).toEqual(
      [
        "channels:history",
        "channels:read",
        "groups:history",
        "groups:read",
        "im:history",
        "im:read",
        "mpim:history",
        "mpim:read",
        "users:read",
      ].sort(),
    );
    for (const scope of SLACK_CHAT_READ_SCOPES) {
      expect(scope).not.toMatch(/write|commands|links/);
    }
  });
});

describe("buildTeamsChatReadAuthUrl", () => {
  it("consents to Chat.Read, User.Read and offline_access for work accounts only", () => {
    const { codeChallenge } = createTeamsPkcePair();
    const { url } = buildTeamsChatReadAuthUrl({
      emailAccountId: "account-1",
      redirectUri: REDIRECT_URI,
      clientId: "azure-client-id",
      codeChallenge,
    });

    const params = new URL(url).searchParams;
    expect(params.get("scope")?.split(" ").sort()).toEqual(
      [...TEAMS_CHAT_READ_SCOPES].sort(),
    );
    expect(params.get("scope")).not.toContain("ChannelMessage.Read.All");
    expect(params.get("prompt")).toBe("consent");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(url).toContain("/organizations/");
  });
});

describe("validateChatReadState", () => {
  it("refuses a state issued for the other provider's flow", () => {
    const { state } = buildSlackChatReadAuthUrl({
      emailAccountId: "account-1",
      redirectUri: REDIRECT_URI,
      clientId: "slack-client-id",
    });

    expect(() =>
      validateChatReadState({
        provider: ChatReadProvider.TEAMS,
        receivedState: state,
        storedState: state,
      }),
    ).toThrow(ChatReadOAuthFailure);
  });

  it("refuses a missing or mismatched stored state", () => {
    const { state } = buildSlackChatReadAuthUrl({
      emailAccountId: "account-1",
      redirectUri: REDIRECT_URI,
      clientId: "slack-client-id",
    });

    expect(() =>
      validateChatReadState({
        provider: ChatReadProvider.SLACK,
        receivedState: state,
        storedState: undefined,
      }),
    ).toThrow(/state/i);
    expect(() =>
      validateChatReadState({
        provider: ChatReadProvider.SLACK,
        receivedState: state,
        storedState: "something-else",
      }),
    ).toThrow(/state/i);
  });

  it("accepts its own state and returns the account", () => {
    const { state } = buildSlackChatReadAuthUrl({
      emailAccountId: "account-1",
      redirectUri: REDIRECT_URI,
      clientId: "slack-client-id",
    });

    expect(
      validateChatReadState({
        provider: ChatReadProvider.SLACK,
        receivedState: state,
        storedState: state,
      }),
    ).toEqual({ emailAccountId: "account-1" });
  });
});

describe("completeSlackChatReadOAuth", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  it("stores the user token on a new ChatReadConnection and never a MessagingChannel", async () => {
    const fetchImpl = jsonResponse({
      ok: true,
      authed_user: {
        id: "U_OWNER",
        token: "xoxp-user",
        scope: "channels:history",
      },
      team: { id: "T_FIXTURE", name: "Fixture Workspace" },
    }) as unknown as typeof fetch;

    const result = await completeSlackChatReadOAuth({
      code: "fixture-code",
      clientId: "slack-client-id",
      clientSecret: "slack-client-secret",
      redirectUri: REDIRECT_URI,
      emailAccountId: "account-1",
      logger,
      fetchImpl,
    });

    expect(result.workspaceId).toBe("T_FIXTURE");
    expect(prisma.__store.chatReadConnection).toHaveLength(1);
    expect(prisma.__store.chatReadConnection[0]).toMatchObject({
      provider: "SLACK",
      accessToken: "xoxp-user",
      workspaceId: "T_FIXTURE",
      providerUserId: "U_OWNER",
      emailAccountId: "account-1",
    });
    expect(prisma.__store.messagingChannel).toHaveLength(0);
  });

  it("refuses a response that carries only a bot token", async () => {
    const fetchImpl = jsonResponse({
      ok: true,
      access_token: "xoxb-bot-token",
      bot_user_id: "B_BOT",
      team: { id: "T_FIXTURE", name: "Fixture Workspace" },
    }) as unknown as typeof fetch;

    await expect(
      completeSlackChatReadOAuth({
        code: "fixture-code",
        clientId: "slack-client-id",
        clientSecret: "slack-client-secret",
        redirectUri: REDIRECT_URI,
        emailAccountId: "account-1",
        logger,
        fetchImpl,
      }),
    ).rejects.toThrow(/Invalid Slack OAuth response/);
    expect(prisma.__store.chatReadConnection).toHaveLength(0);
  });

  it("surfaces a Slack OAuth error without creating a connection", async () => {
    const fetchImpl = jsonResponse({
      ok: false,
      error: "invalid_code",
    }) as unknown as typeof fetch;

    await expect(
      completeSlackChatReadOAuth({
        code: "fixture-code",
        clientId: "slack-client-id",
        clientSecret: "slack-client-secret",
        redirectUri: REDIRECT_URI,
        emailAccountId: "account-1",
        logger,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ reason: "provider_error" });
    expect(prisma.__store.chatReadConnection).toHaveLength(0);
  });
});

describe("completeTeamsChatReadOAuth", () => {
  let prisma: MemoryChatReadPrisma;

  beforeEach(() => {
    prisma = createMemoryChatReadPrisma();
    prismaMock.current = prisma;
  });

  const teamsFetch = (me: unknown, tenantId = "tenant-fixture") =>
    vi.fn(async (url: string) => {
      if (url.includes("/oauth2/v2.0/token")) {
        return new Response(
          JSON.stringify({
            access_token: "graph-token",
            refresh_token: "graph-refresh",
            expires_in: 3599,
            scope: TEAMS_CHAT_READ_SCOPES.join(" "),
            tenant_id: tenantId,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(me), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

  it("refuses a personal Microsoft account cleanly and stores nothing", async () => {
    const fetchImpl = teamsFetch(
      { id: "msa-user", displayName: "Personal User" },
      MICROSOFT_PERSONAL_TENANT_ID,
    );

    await expect(
      completeTeamsChatReadOAuth({
        code: "fixture-code",
        codeVerifier: "fixture-verifier",
        clientId: "azure-client-id",
        clientSecret: "azure-client-secret",
        redirectUri: REDIRECT_URI,
        emailAccountId: "account-1",
        logger,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ reason: "personal_account_unsupported" });

    expect(prisma.__store.chatReadConnection).toHaveLength(0);
  });

  it("refuses when Graph returns no work profile", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("/oauth2/v2.0/token")) {
        return new Response(
          JSON.stringify({ access_token: "graph-token", expires_in: 3599 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: { code: "InvalidAuthenticationToken" } }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    await expect(
      completeTeamsChatReadOAuth({
        code: "fixture-code",
        codeVerifier: "fixture-verifier",
        clientId: "azure-client-id",
        clientSecret: "azure-client-secret",
        redirectUri: REDIRECT_URI,
        emailAccountId: "account-1",
        logger,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ reason: "personal_account_unsupported" });

    expect(prisma.__store.chatReadConnection).toHaveLength(0);
  });

  it("stores a work or school account with its refresh token", async () => {
    const fetchImpl = teamsFetch({
      id: "graph-user-1",
      displayName: "Fixture Person",
      userPrincipalName: "fixture.person@fixture.test",
      userType: "Member",
    });

    const result = await completeTeamsChatReadOAuth({
      code: "fixture-code",
      codeVerifier: "fixture-verifier",
      clientId: "azure-client-id",
      clientSecret: "azure-client-secret",
      redirectUri: REDIRECT_URI,
      emailAccountId: "account-1",
      logger,
      fetchImpl,
    });

    expect(result.workspaceId).toBe("tenant-fixture");
    expect(prisma.__store.chatReadConnection[0]).toMatchObject({
      provider: "TEAMS",
      accessToken: "graph-token",
      refreshToken: "graph-refresh",
      providerUserId: "graph-user-1",
      workspaceName: "fixture.test",
    });
    expect(prisma.__store.messagingChannel).toHaveLength(0);
  });
});

describe("read-only surface", () => {
  it("allows no mutating Graph request against chats or messages", () => {
    for (const allowed of GRAPH_CHAT_READ_REQUESTS) {
      if (allowed.method === "GET") continue;
      expect(allowed.path.source).not.toMatch(/chats|messages/);
    }
  });

  it("allows GET of one message by id, but nothing after the id and no mutation of it", () => {
    const messagePath = "/me/chats/19%3Aabc%40thread.v2/messages/msg-1";
    const somethingAfterTheId = `${messagePath}/extra`;

    const isAllowed = (method: string, path: string) =>
      GRAPH_CHAT_READ_REQUESTS.some(
        (request) => request.method === method && request.path.test(path),
      );

    expect(isAllowed("GET", messagePath)).toBe(true);
    expect(isAllowed("GET", somethingAfterTheId)).toBe(false);
    for (const method of ["POST", "PATCH", "DELETE"]) {
      expect(isAllowed(method, messagePath)).toBe(false);
      expect(isAllowed(method, somethingAfterTheId)).toBe(false);
    }
  });

  it("refuses every Slack method outside the read-only allow-list", () => {
    for (const method of [
      "chat.postMessage",
      "chat.update",
      "chat.delete",
      "reactions.add",
      "conversations.join",
    ]) {
      expect(SLACK_CHAT_READ_METHODS).not.toContain(method);
    }
  });
});
