export type ToolThread = { messageId: string | null; subject: string | null };

type Part = { type: string; state?: unknown; output?: unknown };

/**
 * The email threads that tool results in these messages returned. A card in a
 * reply is trusted only when its thread is one of them.
 */
export function collectToolThreads(
  messages: ReadonlyArray<{ parts?: ReadonlyArray<{ type: string }> }>,
): Map<string, ToolThread> {
  const threads = new Map<string, ToolThread>();
  const add = (threadId: string, thread: ToolThread) => {
    if (!threads.get(threadId)?.messageId) threads.set(threadId, thread);
  };
  const collect = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    for (const [key, entry] of Object.entries(record)) {
      if (key === "threadId" && typeof entry === "string") {
        add(entry, {
          messageId: stringOrNull(record.messageId),
          subject: stringOrNull(record.subject),
        });
      } else if (key === "threadIds" && Array.isArray(entry)) {
        for (const id of entry)
          if (typeof id === "string")
            add(id, { messageId: null, subject: null });
      } else {
        collect(entry);
      }
    }
  };

  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (isToolPart(part) && isSuccessfulToolOutput(part))
        collect(part.output);
    }
  }
  return threads;
}

export function isToolPart(part: { type: string }): part is Part {
  return part.type.startsWith("tool-");
}

export function isSuccessfulToolOutput(part: Part) {
  if (part.state !== "output-available") return false;
  const { output } = part;
  return !(typeof output === "object" && output !== null && "error" in output);
}

function stringOrNull(value: unknown) {
  return typeof value === "string" ? value : null;
}
