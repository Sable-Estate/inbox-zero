import { describe, expect, it } from "vitest";
import { collectToolThreads } from "@/components/assistant-chat/tool-threads";

describe("collectToolThreads", () => {
  it("collects thread IDs from successful tool outputs only", () => {
    const parts = [
      {
        type: "tool-searchInbox",
        state: "output-available",
        output: {
          messages: [{ threadId: "thread-1", messageId: "m-1", subject: "Hi" }],
        },
      },
      {
        type: "tool-moveThreadsToFolder",
        state: "output-available",
        output: { result: { threadIds: ["thread-2", "thread-3"] } },
      },
      {
        type: "tool-readEmail",
        state: "output-available",
        output: { error: "Failed to read email", threadId: "thread-bad" },
      },
      {
        type: "tool-readEmail",
        state: "input-available",
        input: { threadId: "thread-input" },
      },
      { type: "text", text: 'threadid="thread-text"' },
    ];

    const threads = collectToolThreads([{ parts }]);

    expect(Object.fromEntries(threads)).toEqual({
      "thread-1": { messageId: "m-1", subject: "Hi" },
      "thread-2": { messageId: null, subject: null },
      "thread-3": { messageId: null, subject: null },
    });
  });
});
