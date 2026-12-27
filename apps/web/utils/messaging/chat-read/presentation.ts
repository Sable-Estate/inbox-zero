/** A message's text as the parts a screen shows: plain, bold, or a labelled link. */
export type ChatToken =
  | { type: "text" | "bold"; text: string }
  | { type: "link"; text: string; href: string };

/**
 * Splits chat text into the parts a screen shows. Slack's `<@U1>`, `<#C1|name>`
 * and `<https://…|label>` marks become names, channel names and labelled links;
 * `*bold*` becomes bold; a bare address becomes a link that keeps its address.
 */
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
