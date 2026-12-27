import { createHash } from "node:crypto";
import { env } from "@/env";
import type { Logger } from "@/utils/logger";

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

/** The public addresses of this server: the setting and any listed in MCP_PUBLIC_ADDRESSES. */
function publicOrigins() {
  const listed = (env.MCP_PUBLIC_ADDRESSES ?? "").split(",");
  return new Set(
    [env.NEXT_PUBLIC_BASE_URL, ...listed]
      .map((address) => originOf(address))
      .filter((origin): origin is string => Boolean(origin)),
  );
}

function originOf(address: string | null | undefined) {
  try {
    return address?.trim() ? new URL(address.trim()).origin : null;
  } catch {
    return null;
  }
}

/** The address a request came to, as a proxy in front of the server reports it. */
function requestOrigin(request: Request) {
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (!host) return originOf(request.url);
  const protocol =
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ||
    new URL(request.url).protocol.replace(":", "");
  return originOf(`${protocol}://${host}`);
}

const warned = new Set<string>();

/**
 * The address Claude derives the domain from: where the request came to when
 * that is one of our public addresses, else the setting.
 */
export function viewerServerAddress(request?: Request, logger?: Logger) {
  const setting =
    originOf(env.NEXT_PUBLIC_BASE_URL) ?? env.NEXT_PUBLIC_BASE_URL;
  const asked = request ? requestOrigin(request) : null;
  const origin = asked && publicOrigins().has(asked) ? asked : setting;
  if (asked && asked !== setting) {
    const pair = `${asked} ${setting}`;
    if (!warned.has(pair)) {
      warned.add(pair);
      logger?.warn(
        "The MCP request came to a different address than NEXT_PUBLIC_BASE_URL",
        { used: origin, setting },
      );
    }
  }
  const base = origin === setting ? env.NEXT_PUBLIC_BASE_URL : origin;
  return `${base.replace(/\/$/, "")}/mcp`;
}
