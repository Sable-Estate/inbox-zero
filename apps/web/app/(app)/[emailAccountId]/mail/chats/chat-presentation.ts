export type ChatListMessage = {
  id: string;
  senderName: string | null;
  sentAt: string | Date;
  text: string;
  isOwn: boolean;
};

export type ChatToken =
  | { type: "text" | "bold"; text: string }
  | { type: "link"; text: string; href: string };

export function chatLastLine(
  message: ChatListMessage | null | undefined,
  kind: string,
): string {
  if (!message) return "No messages yet";
  const text = chatMessageTokens(message.text, new Map())
    .map((token) => token.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (kind === "DM") return text;
  return `${message.isOwn ? "You" : message.senderName || "someone"}: ${text}`;
}

export function chatRowTime(value: string | Date, now = new Date()): string {
  const date = new Date(value);
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString([], { weekday: "short" });
}

export function countUnreadConversations(
  conversations: Array<{ unreadCount: number }>,
): number {
  return conversations.filter((conversation) => conversation.unreadCount > 0)
    .length;
}

export function shouldChatRefresh(hidden: boolean): number {
  return hidden ? 0 : 30_000;
}

export function mergeChatPages<T extends { id: string }>(
  older: T[],
  newest: T[],
): T[] {
  const messages = new Map<string, T>();
  for (const message of [...older, ...newest])
    messages.set(message.id, message);
  return [...messages.values()];
}

export function isChatTypingTarget(target: {
  tagName: string;
  isContentEditable: boolean;
}): boolean {
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}

export function chatMessageTokens(
  text: string,
  senderNames: Map<string, string>,
): ChatToken[] {
  const tokens: ChatToken[] = [];
  const pattern = /<([^>]+)>|\*([^*\n]+)\*|https?:\/\/[^\s<]+/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    if (index > last)
      tokens.push({ type: "text", text: text.slice(last, index) });
    if (match[0].startsWith("*")) {
      tokens.push({ type: "bold", text: match[2] });
    } else if (match[0].startsWith("http")) {
      tokens.push({ type: "link", text: match[0], href: match[0] });
    } else {
      tokens.push(slackToken(match[1], senderNames));
    }
    last = index + match[0].length;
  }
  if (last < text.length) tokens.push({ type: "text", text: text.slice(last) });
  return tokens;
}

function slackToken(mark: string, senderNames: Map<string, string>): ChatToken {
  if (/^\/?script$/i.test(mark)) {
    return { type: "text", text: `<${mark}>` };
  }
  const [target, label] = mark.split("|");
  if (target.startsWith("@")) {
    return {
      type: "text",
      text: senderNames.get(target.slice(1)) || "someone",
    };
  }
  if (target.startsWith("#")) {
    return { type: "text", text: `#${label || target.slice(1) || "channel"}` };
  }
  const text = label || target;
  if (/^https?:\/\//i.test(target)) return { type: "link", text, href: target };
  return { type: "text", text };
}
