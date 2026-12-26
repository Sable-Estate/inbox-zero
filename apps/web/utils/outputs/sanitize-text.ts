import { stripAssistantTags } from "@/components/assistant-chat/assistant-tag-normalization";

/**
 * Converts the assistant's card markup (`<email>`, `<rule-suggestion>` and the
 * like) down to the plain text a saved output stores. The cards carry no
 * readable text in their attributes, so this drops the tags and keeps
 * everything the model wrote around and between them.
 */
export function stripAssistantMarkup(text: string): string {
  return trimLineEnds(
    stripAssistantTags(text).replace(/\n{3,}/g, "\n\n"),
  ).trim();
}

// A regex for trailing blanks backtracks over every long run of spaces.
function trimLineEnds(text: string) {
  let result = "";
  let copyFrom = 0;
  let runStart = -1;

  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === " " || character === "\t") {
      if (runStart === -1) runStart = index;
    } else {
      if (character === "\n" && runStart !== -1) {
        result += text.slice(copyFrom, runStart);
        copyFrom = index;
      }
      runStart = -1;
    }
  }

  return result + text.slice(copyFrom);
}
