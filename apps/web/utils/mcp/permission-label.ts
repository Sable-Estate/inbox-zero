import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

export type McpToolSwitches = {
  mailboxTools: boolean;
  chatTools: boolean;
  driveChangeTools: boolean;
};

// Each text names everything the scope opens in utils/mcp/server.ts.
export function getMcpPermissionLabel(
  scope: "mcp:read" | "mcp:write",
  { mailboxTools, chatTools, driveChangeTools }: McpToolSwitches,
): MessageDescriptor {
  if (scope === "mcp:read") {
    if (mailboxTools) {
      return chatTools
        ? msg`Read and search your mail, messages and files (required)`
        : msg`Read and search your mail and files (required)`;
    }
    return chatTools
      ? msg`Read and search your messages, and view rules and statistics (required)`
      : msg`View rules and statistics (required)`;
  }
  if (!mailboxTools) {
    return msg`Manage rules, including rules that act on your mail`;
  }
  return driveChangeTools
    ? msg`Create drafts, save answers, organize mail and files, and manage rules`
    : msg`Create drafts, save answers, organize mail, and manage rules`;
}
