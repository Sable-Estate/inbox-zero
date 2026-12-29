// @vitest-environment jsdom

import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpSection } from "@/app/(app)/[emailAccountId]/settings/McpSection";
import McpConsentPage from "@/app/(landing)/mcp/consent/page";
import { getMcpToolSwitches } from "@/utils/mcp/config";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/utils/auth", () => ({
  auth: async () => ({ user: { id: "user-1" }, session: {} }),
  betterAuthConfig: {
    api: { getOAuthClientPublic: async () => ({ client_name: "Test AI app" }) },
  },
}));
vi.mock("@/utils/mcp/access", () => ({
  getMcpServerAccess: async () => ({ available: true, enabled: true }),
}));
vi.mock("@/utils/mcp/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcp/config")>()),
  isMcpServerAvailable: () => true,
  getMcpScopes: () => ["mcp:read", "mcp:write", "mcp:send", "offline_access"],
  getMcpToolSwitches: vi.fn(),
}));
vi.mock("@/utils/actions/api-key", () => ({
  updateMcpServerAccessAction: vi.fn(),
  reduceMcpConnectionScopesAction: vi.fn(),
  revokeMcpConnectionAction: vi.fn(),
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ execute: vi.fn(), executeAsync: vi.fn() }),
}));
vi.mock("@/hooks/useApiKeys", () => ({
  useApiKeys: () => ({
    data: {
      mcpServerAvailable: true,
      mcpServerEnabled: true,
      mcpToolSwitches: getMcpToolSwitches(),
      mcpConnections: [
        {
          clientId: "client-1",
          name: "Test AI app",
          scopes: ["mcp:read", "mcp:write"],
        },
      ],
    },
    isLoading: false,
    mutate: vi.fn(),
  }),
}));

const rulesOnly = "Manage rules, including rules that act on your mail";
const mailWrite =
  "Create drafts, save answers, organize mail, and manage rules";
const mailAndFilesWrite =
  "Create drafts, save answers, organize mail and files, and manage rules";

describe("MCP permissions on the consent page and in settings", () => {
  afterEach(cleanup);

  // Changing drive files needs the mailbox tools, so that pair can't occur
  // without them; the text then stays with what is offered.
  it.each([
    [
      true,
      true,
      true,
      "Read and search your mail, messages and files (required)",
      mailAndFilesWrite,
    ],
    [
      true,
      true,
      false,
      "Read and search your mail, messages and files (required)",
      mailWrite,
    ],
    [
      true,
      false,
      true,
      "Read and search your mail and files (required)",
      mailAndFilesWrite,
    ],
    [
      true,
      false,
      false,
      "Read and search your mail and files (required)",
      mailWrite,
    ],
    [
      false,
      true,
      true,
      "Read and search your messages, and view rules and statistics (required)",
      rulesOnly,
    ],
    [
      false,
      true,
      false,
      "Read and search your messages, and view rules and statistics (required)",
      rulesOnly,
    ],
    [false, false, true, "View rules and statistics (required)", rulesOnly],
    [false, false, false, "View rules and statistics (required)", rulesOnly],
  ])("mailbox %s, chats %s, drive changes %s", async (mailboxTools, chatTools, driveChangeTools, read, write) => {
    vi.mocked(getMcpToolSwitches).mockReturnValue({
      mailboxTools,
      chatTools,
      driveChangeTools,
    });

    render(
      await McpConsentPage({
        searchParams: Promise.resolve({
          client_id: "client-1",
          scope: "mcp:read mcp:write mcp:send",
          sig: "signature",
        }),
      }),
    );
    expect(
      screen
        .getAllByRole("checkbox")
        .map((checkbox) => checkbox.getAttribute("aria-label")),
    ).toEqual([read, write, "Send email"]);
    cleanup();

    render(
      <I18nProvider i18n={setupI18n({ locale: "en", messages: { en: {} } })}>
        <McpSection />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "MCP apps (1)" }));
    expect(
      within(screen.getByRole("dialog"))
        .getAllByRole("switch")
        .map((permission) => permission.getAttribute("aria-label")),
    ).toEqual(
      [read, write, "Send email", "Offline access"].map(
        (label) => `${label} for Test AI app`,
      ),
    );
  });
});
