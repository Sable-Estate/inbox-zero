import { describe, expect, it } from "vitest";
import { extractEmailSourcesFromParts } from "./extract-sources-from-parts";

describe("extractEmailSourcesFromParts", () => {
  it("returns one source per tool-readEmail call", () => {
    const parts = [
      {
        type: "tool-readEmail",
        output: {
          messageId: "m1",
          threadId: "t1",
          subject: "Invoice #42",
          externalUrl: "https://mail.example/m1",
        },
      },
    ];
    const sources = extractEmailSourcesFromParts(parts, "ea_1");
    expect(sources).toEqual([
      {
        kind: "EMAIL",
        emailAccountId: "ea_1",
        messageId: "m1",
        threadId: "t1",
        conversationId: null,
        fileId: null,
        title: "Invoice #42",
        link: "/ea_1/mail?thread-id=t1",
      },
    ]);
  });

  it("resolves an <email> card referencing a thread a tool actually returned", () => {
    const parts = [
      {
        type: "tool-searchInbox",
        output: {
          messages: [
            { messageId: "m2", threadId: "t2", subject: "Renewal notice" },
          ],
        },
      },
      { type: "text", text: 'Here it is:\n<email threadid="t2"></email>' },
    ];
    const sources = extractEmailSourcesFromParts(parts, "ea_1");
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      threadId: "t2",
      title: "Renewal notice",
    });
  });

  it("ignores an <email> card referencing a thread no tool returned in this message", () => {
    const parts = [
      {
        type: "text",
        text: 'Here it is:\n<email threadid="hallucinated"></email>',
      },
    ];
    expect(extractEmailSourcesFromParts(parts, "ea_1")).toEqual([]);
  });

  it("does not create a source from a search hit alone", () => {
    const parts = [
      {
        type: "tool-searchInbox",
        output: { messages: [{ messageId: "m3", threadId: "t3" }] },
      },
    ];
    expect(extractEmailSourcesFromParts(parts, "ea_1")).toEqual([]);
  });

  it("dedupes the same thread seen via readEmail and an <email> card", () => {
    const parts = [
      {
        type: "tool-readEmail",
        output: { messageId: "m1", threadId: "t1", subject: "Invoice #42" },
      },
      { type: "text", text: '<email threadid="t1"></email>' },
    ];
    expect(extractEmailSourcesFromParts(parts, "ea_1")).toHaveLength(1);
  });

  it("supports <email-detail> cards and the id attribute", () => {
    const parts = [
      {
        type: "tool-readEmail",
        output: { messageId: "m1", threadId: "t1", subject: "Invoice #42" },
      },
      { type: "text", text: '<email-detail id="t1"></email-detail>' },
    ];
    expect(extractEmailSourcesFromParts(parts, "ea_1")).toHaveLength(1);
  });
});
