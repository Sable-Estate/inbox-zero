import { extractEmailSourcesFromParts } from "./extract-sources-from-parts";
import { stripAssistantMarkup } from "./sanitize-text";
import type { ResolvedOutputSource } from "./types";

const TITLE_MAX_LENGTH = 120;

type ChatMessagePart = { type: string; text?: string };
type ChatMessageRow = { id: string; role: string; parts: unknown };

export type ExtractedOutput = {
  title: string;
  text: string;
  sources: ResolvedOutputSource[];
};

/**
 * Builds what a Save of `messageId` would store, straight from the chat's
 * own persisted messages — the browser only ever sends the message id.
 */
export function extractOutputFromChatMessages({
  messages,
  messageId,
  emailAccountId,
}: {
  messages: ReadonlyArray<ChatMessageRow>;
  messageId: string;
  emailAccountId: string;
}): ExtractedOutput | null {
  const index = messages.findIndex((message) => message.id === messageId);
  if (index === -1) return null;

  const message = messages[index];
  if (message.role !== "assistant") return null;

  const parts = partsOf(message);
  const text = extractPlainText(parts);
  if (!text) return null;

  const title = findPrecedingQuestionTitle(messages, index) ?? firstLine(text);

  let sources = extractEmailSourcesFromParts(parts, emailAccountId);
  if (sources.length === 0) {
    sources = findNearestEarlierSources(messages, index, emailAccountId);
  }

  return { title, text, sources };
}

function partsOf(message: ChatMessageRow): ChatMessagePart[] {
  return Array.isArray(message.parts)
    ? (message.parts as ChatMessagePart[])
    : [];
}

function extractPlainText(parts: ReadonlyArray<ChatMessagePart>): string {
  return parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => stripAssistantMarkup(part.text as string))
    .join("\n\n")
    .trim();
}

function firstLine(text: string): string {
  return text.split("\n")[0].slice(0, TITLE_MAX_LENGTH);
}

function findPrecedingQuestionTitle(
  messages: ReadonlyArray<ChatMessageRow>,
  beforeIndex: number,
): string | null {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    if (messages[i].role !== "user") continue;
    const text = extractPlainText(partsOf(messages[i]));
    if (text) return firstLine(text);
  }
  return null;
}

function findNearestEarlierSources(
  messages: ReadonlyArray<ChatMessageRow>,
  beforeIndex: number,
  emailAccountId: string,
): ResolvedOutputSource[] {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    if (messages[i].role !== "assistant") continue;
    const earlierSources = extractEmailSourcesFromParts(
      partsOf(messages[i]),
      emailAccountId,
    );
    if (earlierSources.length > 0) return earlierSources;
  }
  return [];
}
