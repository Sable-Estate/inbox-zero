import { prefixPath } from "@/utils/path";
import type { ResolvedOutputSource } from "./types";

type MessagePart = { type: string; text?: string; output?: unknown };

type EmailMeta = {
  messageId?: string;
  subject?: string;
};

const EMAIL_TAG_PATTERN = /<(?:email|email-detail)\b([^>]*)>/gi;

/**
 * The emails a reply is based on: every tool-readEmail call, plus every
 * `<email>`/`<email-detail>` card shown in its text, each thread once. A
 * search hit alone (tool-searchInbox) is only used to label a card — it is
 * never a source by itself. Only trusts a thread id a tool in this same
 * message actually returned, the same rule the renderer uses for cards.
 */
export function extractEmailSourcesFromParts(
  parts: ReadonlyArray<MessagePart>,
  emailAccountId: string,
): ResolvedOutputSource[] {
  const lookup = new Map<string, EmailMeta>();
  const orderedThreadIds: string[] = [];
  const seen = new Set<string>();

  const addSource = (threadId: string) => {
    if (seen.has(threadId)) return;
    seen.add(threadId);
    orderedThreadIds.push(threadId);
  };

  for (const part of parts) {
    if (part.type === "tool-readEmail") {
      const output = part.output as
        | { threadId?: string; messageId?: string; subject?: string }
        | undefined;
      if (output && typeof output.threadId === "string") {
        lookup.set(output.threadId, {
          messageId: output.messageId,
          subject: output.subject,
        });
        addSource(output.threadId);
      }
    } else if (part.type === "tool-searchInbox") {
      const output = part.output as
        | {
            messages?: Array<{
              threadId?: string;
              messageId?: string;
              subject?: string;
            }>;
          }
        | undefined;
      for (const item of output?.messages ?? []) {
        if (typeof item.threadId === "string" && !lookup.has(item.threadId)) {
          lookup.set(item.threadId, {
            messageId: item.messageId,
            subject: item.subject,
          });
        }
      }
    } else if (part.type === "text" && typeof part.text === "string") {
      for (const match of part.text.matchAll(EMAIL_TAG_PATTERN)) {
        const attrs = match[1];
        const threadId =
          extractTagAttr(attrs, "threadid") ?? extractTagAttr(attrs, "id");
        if (threadId && lookup.has(threadId)) addSource(threadId);
      }
    }
  }

  return orderedThreadIds.map((threadId) => {
    const meta = lookup.get(threadId);
    return {
      kind: "EMAIL" as const,
      emailAccountId,
      messageId: meta?.messageId ?? null,
      threadId,
      conversationId: null,
      fileId: null,
      title: meta?.subject ?? null,
      link: prefixPath(
        emailAccountId,
        `/mail?${new URLSearchParams({ "thread-id": threadId })}`,
      ),
    };
  });
}

function extractTagAttr(attrs: string, name: string): string | undefined {
  const doubleQuoted = attrs.match(
    new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i"),
  );
  if (doubleQuoted) return doubleQuoted[1];
  const singleQuoted = attrs.match(
    new RegExp(`${name}\\s*=\\s*'([^']*)'`, "i"),
  );
  return singleQuoted?.[1];
}
