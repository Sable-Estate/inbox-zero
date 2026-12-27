/** Slack has no stored deep link, so it is built from the workspace and channel ids. Teams stores Graph's own `webUrl`, when it gave one. */
export function openUrlFor(conversation: {
  provider: "SLACK" | "TEAMS";
  workspaceId: string;
  providerConversationId: string;
  webUrl: string | null;
}): string | null {
  if (conversation.provider === "TEAMS") return conversation.webUrl;
  return `https://app.slack.com/client/${encodeURIComponent(conversation.workspaceId)}/${encodeURIComponent(conversation.providerConversationId)}`;
}

/**
 * The chat app's own address to answer in, only when it is https on exactly
 * app.slack.com or teams.microsoft.com. Anything else falls back to Raven Elite.
 */
export function chatAppUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (
      parsed.hostname !== "app.slack.com" &&
      parsed.hostname !== "teams.microsoft.com"
    )
      return null;
    return parsed.href;
  } catch {
    return null;
  }
}
