import { BRAND_URL } from "@/utils/branding";
import { SOURCE_REPOSITORY_URL } from "@/utils/source-repository";
import { env } from "@/env";
import type { McpToolSwitches } from "@/utils/mcp/permission-label";
import { isChatReadEnabled } from "@/utils/messaging/chat-read/config";

export const MCP_SCOPES = [
  "mcp:read",
  "mcp:write",
  "mcp:send",
  "offline_access",
] as const;
export const MCP_DOCS_URL = `${BRAND_URL}/mcp`;
export const MCP_GUIDE_URL = SOURCE_REPOSITORY_URL;

export function getMcpScopes() {
  return MCP_SCOPES.filter(
    (scope) => scope !== "mcp:send" || isMcpSendAvailable(),
  );
}

// send_mail lives in the mail client, so sending needs the mailbox tools and
// the mail app as well as deployment-wide sending.
export function isMcpSendAvailable() {
  return Boolean(
    env.NEXT_PUBLIC_EMAIL_SEND_ENABLED &&
      env.NEXT_PUBLIC_MAIL_APP_ENABLED &&
      env.MCP_MAILBOX_TOOLS_ENABLED,
  );
}

export function getMcpToolSwitches(): McpToolSwitches {
  return {
    mailboxTools: env.MCP_MAILBOX_TOOLS_ENABLED,
    chatTools: isChatReadEnabled(),
    driveChangeTools: isMcpSendAvailable(),
  };
}

export function isMcpServerAvailable() {
  if (!env.MCP_SERVER_ENABLED) return false;
  const url = new URL(env.NEXT_PUBLIC_BASE_URL);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

export function getMcpResourceUrl() {
  return `${env.NEXT_PUBLIC_BASE_URL}/mcp`;
}

export function getMcpProtectedResourceMetadata() {
  return {
    resource: getMcpResourceUrl(),
    authorization_servers: [`${env.NEXT_PUBLIC_BASE_URL}/api/auth`],
    scopes_supported: getMcpScopes(),
    bearer_methods_supported: ["header"],
    resource_documentation: MCP_DOCS_URL,
  };
}
