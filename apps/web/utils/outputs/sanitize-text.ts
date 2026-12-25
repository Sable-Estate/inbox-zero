const SELF_CLOSING_TAGS = ["rule-suggestion"];
const UNWRAP_TAGS = ["email", "email-detail", "emails", "rule-suggestions"];

/**
 * Converts the assistant's `<email>`, `<email-detail>` and `<rule-suggestion>`
 * markup (see components/assistant-chat/assistant-tag-normalization.ts) down
 * to the plain text a saved output stores. These tags carry no readable inner
 * text of their own, so this amounts to dropping them and keeping everything
 * else the model wrote around them.
 */
export function stripAssistantMarkup(text: string): string {
  let result = text;

  for (const tag of SELF_CLOSING_TAGS) {
    result = result.replace(new RegExp(`<${tag}\\b[^>]*/?>`, "gi"), "");
  }

  // Two passes: the outer wrapper tags (<emails>, <rule-suggestions>) contain
  // the inner tags, so the first pass unwraps the inner ones and the second
  // removes the now-empty wrapper.
  for (let pass = 0; pass < 2; pass++) {
    for (const tag of UNWRAP_TAGS) {
      result = result.replace(
        new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi"),
        "$1",
      );
      result = result.replace(new RegExp(`<${tag}\\b[^>]*/>`, "gi"), "");
    }
  }

  return result
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}
