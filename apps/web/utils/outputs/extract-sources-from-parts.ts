import { findEmailCardThreadIds } from "@/components/assistant-chat/assistant-tag-normalization";
import {
  collectToolThreads,
  isSuccessfulToolOutput,
  isToolPart,
  type ToolThread,
} from "@/components/assistant-chat/tool-threads";
import { prefixPath } from "@/utils/path";
import type { ResolvedOutputSource } from "./types";

type MessagePart = {
  type: string;
  text?: string;
  state?: unknown;
  output?: unknown;
};

/**
 * The emails the last of these messages is based on: every email it read, plus
 * every card shown in its text, each thread once. A search hit alone is never
 * a source by itself. A card counts when any tool in these messages returned
 * its thread, the same rule the chat uses to show it.
 *
 * A reply that neither looked anything up nor shows a card builds on the reply
 * before it, so it takes that one's sources. Any other reply without a source
 * of its own has none: an older reply's emails would be the wrong ones.
 */
export function extractEmailSources(
  messages: ReadonlyArray<{ role: string; parts: ReadonlyArray<MessagePart> }>,
  emailAccountId: string,
): ResolvedOutputSource[] {
  const reply = messages.findLast(
    ({ role, parts }) =>
      role === "assistant" &&
      parts.some((part) => isToolPart(part) || cardThreadIds(part).length > 0),
  );
  if (!reply) return [];

  const knownThreads = collectToolThreads(messages);
  const threads = new Map<string, ToolThread>();
  for (const part of reply.parts) {
    if (part.type === "tool-readEmail" && isSuccessfulToolOutput(part)) {
      const output = part.output as Partial<ToolThread> & { threadId?: string };
      if (output?.threadId) {
        threads.set(output.threadId, {
          messageId: output.messageId ?? null,
          subject: output.subject ?? null,
        });
      }
    }
    for (const threadId of cardThreadIds(part)) {
      const thread = threadId && knownThreads.get(threadId);
      if (thread && !threads.has(threadId)) threads.set(threadId, thread);
    }
  }

  return Array.from(threads, ([threadId, { messageId, subject }]) => ({
    kind: "EMAIL" as const,
    emailAccountId,
    messageId,
    threadId,
    conversationId: null,
    fileId: null,
    title: subject,
    link: prefixPath(
      emailAccountId,
      `/mail?${new URLSearchParams({ "thread-id": threadId })}`,
    ),
  }));
}

function cardThreadIds(part: MessagePart) {
  return part.type === "text" && typeof part.text === "string"
    ? findEmailCardThreadIds(part.text)
    : [];
}
