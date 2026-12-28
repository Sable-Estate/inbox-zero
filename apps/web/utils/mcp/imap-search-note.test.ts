import { describe, expect, it, vi } from "vitest";
import { searchInboxForMcp } from "@/utils/mcp/email-tools";

const { providerMock } = vi.hoisted(() => ({ providerMock: vi.fn() }));

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: async () => ({ id: "acc", provider: "imap" }),
}));
vi.mock("@/utils/mcp/mailbox-budget", () => ({
  createMcpEmailProvider: async () => providerMock(),
  MailboxBusyError: class extends Error {},
}));

describe("MCP search on an IMAP mailbox", () => {
  it("says when bodies were not searched", async () => {
    providerMock.mockReturnValue({
      searchMessages: async () => ({
        messages: [],
        notice: "bodies_not_searched",
      }),
    });
    const result = await searchInboxForMcp({
      userId: "u",
      query: "报告",
      logger: {
        info() {},
        warn() {},
        error() {},
        trace() {},
        with() {
          return this;
        },
      } as never,
    } as never);
    expect(result.note).toMatch(/bodies were not searched/);
  });
});
