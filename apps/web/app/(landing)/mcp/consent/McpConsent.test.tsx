// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpConsent } from "@/app/(landing)/mcp/consent/McpConsent";

vi.mock("@/utils/actions/api-key", () => ({
  updateMcpServerAccessAction: vi.fn(),
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ executeAsync: vi.fn() }),
}));

const rulesOnly = "Manage rules, including rules that act on your mail";
const mailWrite = "Create drafts, organize mail, and manage rules";
const mailAndFilesWrite =
  "Create drafts, organize mail and files, and manage rules";

describe("MCP consent permissions", () => {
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
  ])("mailbox %s, chats %s, drive changes %s", (mailboxTools, chatTools, driveChangeTools, read, write) => {
    render(
      <McpConsent
        clientName="Test AI app"
        scopes={["mcp:read", "mcp:write", "mcp:send"]}
        enabled
        mailboxTools={mailboxTools}
        chatTools={chatTools}
        driveChangeTools={driveChangeTools}
      />,
    );

    expect(
      screen
        .getAllByRole("checkbox")
        .map((checkbox) => checkbox.getAttribute("aria-label")),
    ).toEqual([read, write, "Send email"]);
  });
});
