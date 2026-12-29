import { describe, expect, it } from "vitest";
import { extractOutputFromChatMessages } from "./extract-output-from-chat";

function textPart(text: string) {
  return [{ type: "text", text }];
}

describe("extractOutputFromChatMessages", () => {
  it("returns null when the message id isn't in this chat", () => {
    const result = extractOutputFromChatMessages({
      messages: [{ id: "u1", role: "user", parts: textPart("Hi") }],
      messageId: "missing",
      emailAccountId: "ea_1",
    });
    expect(result).toBeNull();
  });

  it("returns null for a user message", () => {
    const result = extractOutputFromChatMessages({
      messages: [{ id: "u1", role: "user", parts: textPart("Hi") }],
      messageId: "u1",
      emailAccountId: "ea_1",
    });
    expect(result).toBeNull();
  });

  it("returns null when the assistant reply has no text", () => {
    const result = extractOutputFromChatMessages({
      messages: [
        { id: "u1", role: "user", parts: textPart("Hi") },
        {
          id: "a1",
          role: "assistant",
          parts: [
            { type: "tool-readEmail", state: "output-available", output: {} },
          ],
        },
      ],
      messageId: "a1",
      emailAccountId: "ea_1",
    });
    expect(result).toBeNull();
  });

  it("takes the title from the first line of the preceding question, cut at 120 characters", () => {
    const longQuestion = `What did ${"a".repeat(140)} say?`;
    const result = extractOutputFromChatMessages({
      messages: [
        {
          id: "u1",
          role: "user",
          parts: textPart(`${longQuestion}\nSecond line.`),
        },
        { id: "a1", role: "assistant", parts: textPart("They said yes.") },
      ],
      messageId: "a1",
      emailAccountId: "ea_1",
    });
    expect(result?.title).toHaveLength(120);
    expect(result?.title).toBe(longQuestion.slice(0, 120));
    expect(result?.text).toBe("They said yes.");
  });

  it("strips assistant markup from the saved text", () => {
    const result = extractOutputFromChatMessages({
      messages: [
        { id: "u1", role: "user", parts: textPart("Find the invoice") },
        {
          id: "a1",
          role: "assistant",
          parts: textPart('Found it.\n<email threadid="t1"></email>'),
        },
      ],
      messageId: "a1",
      emailAccountId: "ea_1",
    });
    expect(result?.text).not.toContain("<email");
  });

  it("collects this reply's own sources", () => {
    const result = extractOutputFromChatMessages({
      messages: [
        { id: "u1", role: "user", parts: textPart("Find the invoice") },
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "tool-readEmail",
              state: "output-available",
              output: { messageId: "m1", threadId: "t1", subject: "Invoice" },
            },
            { type: "text", text: "Found it." },
          ],
        },
      ],
      messageId: "a1",
      emailAccountId: "ea_1",
    });
    expect(result?.sources).toHaveLength(1);
    expect(result?.sources[0].threadId).toBe("t1");
  });

  it("falls back to the nearest earlier reply's sources when this one has none", () => {
    const result = extractOutputFromChatMessages({
      messages: [
        { id: "u1", role: "user", parts: textPart("Find the invoice") },
        {
          id: "a1",
          role: "assistant",
          parts: [
            {
              type: "tool-readEmail",
              state: "output-available",
              output: { messageId: "m1", threadId: "t1", subject: "Invoice" },
            },
            { type: "text", text: "Found it." },
          ],
        },
        { id: "u2", role: "user", parts: textPart("When was it sent?") },
        { id: "a2", role: "assistant", parts: textPart("Last Tuesday.") },
      ],
      messageId: "a2",
      emailAccountId: "ea_1",
    });
    expect(result?.sources).toHaveLength(1);
    expect(result?.sources[0].threadId).toBe("t1");
  });

  it("returns an empty source list when no earlier reply has sources either", () => {
    const result = extractOutputFromChatMessages({
      messages: [
        { id: "u1", role: "user", parts: textPart("Hi") },
        { id: "a1", role: "assistant", parts: textPart("Hello!") },
      ],
      messageId: "a1",
      emailAccountId: "ea_1",
    });
    expect(result?.sources).toEqual([]);
  });

  it("ignores threads that only a later message returned", () => {
    const result = extractOutputFromChatMessages({
      messages: [
        { id: "u1", role: "user", parts: textPart("Find the invoice") },
        {
          id: "a1",
          role: "assistant",
          parts: textPart('Here: <email threadid="t1"></email>'),
        },
        {
          id: "a2",
          role: "assistant",
          parts: [
            {
              type: "tool-readEmail",
              state: "output-available",
              output: { messageId: "m1", threadId: "t1", subject: "Invoice" },
            },
          ],
        },
      ],
      messageId: "a1",
      emailAccountId: "ea_1",
    });
    expect(result?.sources).toEqual([]);
  });
});
