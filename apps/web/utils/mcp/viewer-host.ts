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

/** The public addresses of this server by host: the setting and any listed in MCP_PUBLIC_ADDRESSES. */
function publicOrigins() {
  const listed = (env.MCP_PUBLIC_ADDRESSES ?? "").split(",");
  const byHost = new Map<string, string>();
  for (const address of [env.NEXT_PUBLIC_BASE_URL, ...listed]) {
    const url = parsed(address);
    if (url) byHost.set(url.host, url.origin);
  }
  return byHost;
}

function parsed(address: string | null | undefined) {
  try {
    return address?.trim() ? new URL(address.trim()) : null;
  } catch {
    return null;
  }
}

/** The host a request came to, as a proxy in front of the server reports it. */
function requestHost(request: Request) {
  const forwarded = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  return forwarded || parsed(request.url)?.host || null;
}

const warned = new Set<string>();

/**
 * The address Claude derives the domain from: where the request came to when
 * that is one of our public addresses, else the setting.
 */
export function viewerServerAddress(request?: Request, logger?: Logger) {
  const setting = parsed(env.NEXT_PUBLIC_BASE_URL);
  const settingOrigin = setting?.origin ?? env.NEXT_PUBLIC_BASE_URL;
  const asked = request ? requestHost(request) : null;
  const matched = asked ? publicOrigins().get(asked) : undefined;
  const origin = matched ?? settingOrigin;
  if (asked && asked !== setting?.host) {
    // One line for each public address, and one for all the others.
    const once = matched ? asked : "other";
    if (!warned.has(once)) {
      warned.add(once);
      logger?.warn(
        "The MCP request came to a different address than NEXT_PUBLIC_BASE_URL",
        {
          usedAddress: origin,
          settingAddress: settingOrigin,
          public: Boolean(matched),
        },
      );
    }
  }
  const base = origin === settingOrigin ? env.NEXT_PUBLIC_BASE_URL : origin;
  return `${base.replace(/\/$/, "")}/mcp`;
}
