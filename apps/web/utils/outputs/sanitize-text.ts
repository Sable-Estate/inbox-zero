import { stripAssistantTags } from "@/components/assistant-chat/assistant-tag-normalization";

/**
 * Converts the assistant's card markup (`<email>`, `<rule-suggestion>` and the
 * like) down to the plain text a saved output stores. The cards carry no
 * readable text in their attributes, so this drops the tags and keeps
 * everything the model wrote around and between them.
 */
export function stripAssistantMarkup(text: string): string {
  return stripAssistantTags(text)
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}
