import { describe, expect, it } from "vitest";
import { extractEmailSources } from "./extract-sources-from-parts";

describe("extractEmailSources", () => {
  it("returns one source per email read", () => {
    expect(sourcesOf([read("t1", "Invoice #42")])).toEqual([
      {
        kind: "EMAIL",
        emailAccountId: "ea_1",
        messageId: "message-of-t1",
        threadId: "t1",
        conversationId: null,
        fileId: null,
        title: "Invoice #42",
        link: "/ea_1/mail?thread-id=t1",
      },
    ]);
  });

  it("takes a card whose thread a tool returned, in every form the chat shows", () => {
    const search = searched("t1", "t2", "t3", "t4", "t5");
    const cards = [
      '<email threadid="t1"></email>',
      '<email-detail id="t2"></email-detail>',
      "<email index=1 threadid='t3' />",
      "&lt;email threadid=&quot;t4&quot;&gt;&lt;/email&gt;",
      "<email threadid=“t5”></email>",
    ].join("\n");

    expect(threadsOf([search, text(cards)])).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
    ]);
  });

  it("does not make a source of a search hit alone", () => {
    expect(threadsOf([searched("t3"), text("Nothing useful.")])).toEqual([]);
  });

  it("counts a thread once when it was read and shown", () => {
    expect(
      threadsOf([read("t1", "Invoice"), text('<email threadid="t1"></email>')]),
    ).toEqual(["t1"]);
  });

  it("takes a card that an earlier reply's search found, not that reply's own source", () => {
    expect(
      sourcesOf(
        [searched("t1", "t2"), read("t1", "Invoice")],
        [text('Here it is: <email threadid="t2"></email>')],
      ),
    ).toEqual([
      expect.objectContaining({
        threadId: "t2",
        messageId: "message-of-t2",
        title: "Subject of t2",
      }),
    ]);
  });

  it("takes a thread that only another tool returned", () => {
    const moved = {
      type: "tool-moveThreadsToFolder",
      state: "output-available",
      output: { result: { threadIds: ["t1"] } },
    };
    expect(sourcesOf([moved], [text('<email threadid="t1"></email>')])).toEqual(
      [
        expect.objectContaining({
          threadId: "t1",
          messageId: null,
          title: null,
        }),
      ],
    );
  });

  it("a follow-up without a lookup or a card builds on the reply before it", () => {
    expect(threadsOf([read("t1", "Invoice")], [text("Last Tuesday.")])).toEqual(
      ["t1"],
    );
  });

  it.each([
    ["shows an unknown card", [text('<email threadid="unknown"></email>')]],
    ["looked something up itself", [searched("t2"), text("Nothing found.")]],
    [
      "failed to read an email",
      [
        {
          type: "tool-readEmail",
          state: "output-available",
          output: { error: "Failed to read email", threadId: "t2" },
        },
        text("I could not read it."),
      ],
    ],
  ])("a reply that %s has no source rather than an older one", (_name, parts) => {
    expect(threadsOf([read("t1", "Invoice")], parts)).toEqual([]);
  });
});

type Part = Parameters<typeof extractEmailSources>[0][number]["parts"][number];

/** The sources of the last of these assistant replies. */
function sourcesOf(...replies: Part[][]) {
  return extractEmailSources(
    replies.flatMap((parts) => [
      { role: "user", parts: [text("Question")] },
      { role: "assistant", parts },
    ]),
    "ea_1",
  );
}

function threadsOf(...replies: Part[][]) {
  return sourcesOf(...replies).map((source) => source.threadId);
}

function text(value: string): Part {
  return { type: "text", text: value };
}

function read(threadId: string, subject: string): Part {
  return {
    type: "tool-readEmail",
    state: "output-available",
    output: { messageId: `message-of-${threadId}`, threadId, subject },
  };
}

function searched(...threadIds: string[]): Part {
  return {
    type: "tool-searchInbox",
    state: "output-available",
    output: {
      messages: threadIds.map((threadId) => ({
        messageId: `message-of-${threadId}`,
        threadId,
        subject: `Subject of ${threadId}`,
      })),
    },
  };
}
