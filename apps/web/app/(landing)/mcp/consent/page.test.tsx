import { beforeEach, describe, expect, it, vi } from "vitest";
import McpConsentPage from "@/app/(landing)/mcp/consent/page";

const { env, auth, getOAuthClientPublic } = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_BASE_URL: "http://localhost:3000",
    MCP_MAILBOX_TOOLS_ENABLED: false,
    NEXT_PUBLIC_CHAT_READ_ENABLED: false,
    NEXT_PUBLIC_EMAIL_SEND_ENABLED: true,
    NEXT_PUBLIC_MAIL_APP_ENABLED: false,
  },
  auth: vi.fn(),
  getOAuthClientPublic: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/env", () => ({ env }));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/utils/auth", () => ({
  auth,
  betterAuthConfig: { api: { getOAuthClientPublic } },
}));
vi.mock("@/utils/mcp/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcp/config")>()),
  isMcpServerAvailable: () => true,
}));
vi.mock("@/utils/mcp/access", () => ({
  getMcpServerAccess: async () => ({ available: true, enabled: true }),
}));
vi.mock("@/app/(landing)/mcp/consent/McpConsent", () => ({
  McpConsent: () => null,
}));

const searchParams = {
  client_id: "client-1",
  scope: "mcp:read offline_access",
  sig: "signature",
};

describe("MCP consent page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getOAuthClientPublic.mockResolvedValue({ client_name: "Test client" });
  });

  it("does not look up the client for an email code session", async () => {
    auth.mockResolvedValue({
      user: { id: "user-1" },
      session: { emailOtp: true },
    });
    await expect(
      McpConsentPage({ searchParams: Promise.resolve(searchParams) }),
    ).resolves.toBeTruthy();
    expect(getOAuthClientPublic).not.toHaveBeenCalled();
  });

  it("looks up the client for a provider session", async () => {
    auth.mockResolvedValue({
      user: { id: "user-1" },
      session: { emailOtp: false },
    });
    const element = await McpConsentPage({
      searchParams: Promise.resolve(searchParams),
    });
    expect(getOAuthClientPublic).toHaveBeenCalledWith(
      expect.objectContaining({ query: { client_id: "client-1" } }),
    );
    expect(element.props.defaultSelectAllScopes).toBe(false);
  });

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ])("passes on which tools are offered: mailbox %s, chats %s, drive changes %s", async (mailboxTools, chatTools, driveChangeTools) => {
    env.MCP_MAILBOX_TOOLS_ENABLED = mailboxTools;
    env.NEXT_PUBLIC_CHAT_READ_ENABLED = chatTools;
    env.NEXT_PUBLIC_MAIL_APP_ENABLED = driveChangeTools;
    auth.mockResolvedValue({
      user: { id: "user-1" },
      session: { emailOtp: false },
    });
    const element = await McpConsentPage({
      searchParams: Promise.resolve(searchParams),
    });
    expect(element.props).toMatchObject({
      mailboxTools,
      chatTools,
      driveChangeTools,
    });
  });

  it("defaults all requested scopes to checked only for HTTPS OpenAI/ChatGPT redirect URIs", async () => {
    auth.mockResolvedValue({
      user: { id: "user-1" },
      session: { emailOtp: false },
    });

    for (const redirect_uri of [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "https://platform.openai.com/apps-manage/oauth",
    ]) {
      const element = await McpConsentPage({
        searchParams: Promise.resolve({ ...searchParams, redirect_uri }),
      });
      expect(element.props.defaultSelectAllScopes).toBe(true);
    }

    for (const redirect_uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "http://chatgpt.com/connector_platform_oauth_redirect",
      "https://evil-chatgpt.com/callback",
      "not-a-url",
    ]) {
      const element = await McpConsentPage({
        searchParams: Promise.resolve({ ...searchParams, redirect_uri }),
      });
      expect(element.props.defaultSelectAllScopes).toBe(false);
    }
  });
});
