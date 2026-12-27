import { createHash } from "node:crypto";
import { env } from "@/env";

export type ViewerHost = "claude" | "chatgpt" | "other";

/** Which AI app is asking, from what it sends; only Claude and ChatGPT are named. */
export function detectViewerHost(request: Request): ViewerHost {
  const agent = (request.headers.get("user-agent") ?? "").toLowerCase();
  if (agent.includes("claude") || agent.includes("anthropic")) return "claude";
  if (agent.includes("openai") || agent.includes("chatgpt")) return "chatgpt";
  return "other";
}

/** Claude serves a view from the first 32 hex characters of the SHA-256 of the server's address. */
export function claudeViewerDomain(serverUrl: string) {
  return `${createHash("sha256").update(serverUrl).digest("hex").slice(0, 32)}.claudemcpcontent.com`;
}

/** The address Claude derives the domain from: the public address of the MCP server. */
export function viewerServerAddress() {
  return `${env.NEXT_PUBLIC_BASE_URL.replace(/\/$/, "")}/mcp`;
}
