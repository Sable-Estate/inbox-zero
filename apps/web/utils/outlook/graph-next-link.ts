import { env } from "@/env";

const GRAPH_HOSTS = new Set([
  "graph.microsoft.com",
  "graph.microsoft.us",
  "dod-graph.microsoft.us",
  "graph.microsoft.de",
  "microsoftgraph.chinacloudapi.cn",
  "canary.graph.microsoft.com",
]);

// A Graph next link is followed only to a Graph address (or the test address)
// and only to the same kind of path it came from, never anywhere else. Returns
// the link unchanged when it is safe, null when it is not.
export function safeGraphNextLink(
  nextLink: string,
  pathSuffix: string,
): string | null {
  let url: URL;
  try {
    url = new URL(nextLink);
  } catch {
    return null;
  }
  const hosts = new Set(GRAPH_HOSTS);
  if (env.MICROSOFT_BASE_URL) {
    try {
      hosts.add(new URL(env.MICROSOFT_BASE_URL).hostname.toLowerCase());
    } catch {
      // An unusable test address adds no allowed host.
    }
  }
  if (!hosts.has(url.hostname.toLowerCase())) return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (!path.endsWith(pathSuffix)) return null;
  return nextLink;
}
