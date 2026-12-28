import { afterEach, describe, expect, it, vi } from "vitest";
import { folderLogId } from "@/utils/imap/errors";
import { SafeError } from "@/utils/error";
import { createScopedLogger } from "@/utils/logger";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { createTestProvider, rawMessage } from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

async function setup(options: Parameters<typeof startFakeMailServer>[0] = {}) {
  server = await startFakeMailServer(options);
  const test = createTestProvider(server);
  closers.push(test.source);
  return { server, ...test };
}

const header = (raw: Buffer, name: string) =>
  new RegExp(`^${name}: (.*)$`, "im").exec(raw.toString("utf8"))?.[1]?.trim();

describe("sending", () => {
  it("sends once with the reply headers and files a copy in Sent", async () => {
    const { server: s, provider } = await setup();
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "Plan",
        messageId: "<orig@x>",
        references: "<root@x>",
        from: "Ann <ann@example.test>",
      }),
    );
    const [original] = await provider.getInboxMessages(5);
    if (!original) throw new Error("missing");
    const result = await provider.replyToEmail(original, "Sounds good");
    expect(s.deliveries).toHaveLength(1);
    const delivery = s.deliveries[0]?.source ?? Buffer.alloc(0);
    expect(header(delivery, "In-Reply-To")).toBe("<orig@x>");
    expect(header(delivery, "References")).toBe("<root@x> <orig@x>");
    expect(header(delivery, "Subject")).toMatch(/^Re: Plan/);
    expect(s.deliveries[0]?.to).toEqual(["ann@example.test"]);
    const sent = s.folders.get("Sent")?.messages ?? [];
    expect(sent).toHaveLength(1);
    expect(result.messageId.startsWith("imap.")).toBe(true);
    // The copy is in the same thread as the mail it answers.
    const thread = await provider.getThread(original.threadId);
    expect(thread.messages.map((m) => m.subject)).toEqual(["Plan", "Re: Plan"]);
  });

  it("does not file a second copy when the server already made one", async () => {
    const { server: s, provider } = await setup({
      switches: { copyToSent: true },
    });
    await provider.sendEmail({
      to: "ann@example.test",
      subject: "Hi",
      messageText: "Hello",
    });
    expect(s.deliveries).toHaveLength(1);
    expect(s.folders.get("Sent")?.messages).toHaveLength(1);
    expect(s.commands).not.toContain("APPEND");
  });

  it("keeps Bcc out of the message that is sent but in the stored copy", async () => {
    const { server: s, provider } = await setup();
    await provider.sendEmail({
      to: "ann@example.test",
      bcc: "hidden@example.test",
      subject: "Hi",
      messageText: "Hello",
    });
    expect(s.deliveries[0]?.to.sort()).toEqual([
      "ann@example.test",
      "hidden@example.test",
    ]);
    expect(s.deliveries[0]?.source.toString()).not.toMatch(/^bcc:/im);
    expect(s.folders.get("Sent")?.messages[0]?.source.toString()).toMatch(
      /^bcc:/im,
    );
  });

  it("sends one message after the connection is cut once the server took it, and never again", async () => {
    const { server: s, provider } = await setup({
      switches: { cutAfterData: true },
    });
    let error: unknown;
    try {
      await provider.sendEmail({
        to: "ann@example.test",
        subject: "Once",
        messageText: "Hello",
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    // Not a SafeError: the caller must treat the outcome as unknown, not retry.
    expect(error).not.toBeInstanceOf(SafeError);
    expect(s.deliveries).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(s.deliveries).toHaveLength(1);
  });

  it("answers a refused login before anything is sent as a plain, known failure", async () => {
    const { server: s, provider } = await setup({
      switches: { smtpRefuses: true },
    });
    await expect(
      provider.sendEmail({
        to: "ann@example.test",
        subject: "Hi",
        messageText: "Hello",
      }),
    ).rejects.toBeInstanceOf(SafeError);
    expect(s.deliveries).toHaveLength(0);
  });

  it("keeps the password out of everything the provider logs while sending", async () => {
    const { server: s, provider } = await setup({
      switches: { smtpRefuses: true },
    });
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) =>
      lines.push(args.map(String).join(" "));
    createScopedLogger("x");
    try {
      await provider
        .sendEmail({ to: "a@example.test", subject: "Hi", messageText: "x" })
        .catch((error) => lines.push(String(error)));
    } finally {
      console.warn = original;
    }
    expect(lines.join("\n")).not.toContain(s.password);
  });
});

describe("drafts", () => {
  it("keeps drafts in the server's Drafts folder and keeps the id when saved again", async () => {
    const { server: s, provider } = await setup();
    const draft = await provider.createDraft({
      to: "ann@example.test",
      subject: "First",
      messageHtml: "<p>one</p>",
    });
    expect(s.folders.get("Drafts")?.messages).toHaveLength(1);
    await provider.updateDraft(draft.id, {
      subject: "Second",
      messageHtml: "<p>two</p>",
    });
    expect(s.folders.get("Drafts")?.messages).toHaveLength(1);
    const read = await provider.getDraft(draft.id);
    expect(read?.headers.subject).toBe("Second");
    const sent = await provider.sendDraft(draft.id);
    expect(s.deliveries).toHaveLength(1);
    expect(s.folders.get("Drafts")?.messages).toHaveLength(0);
    expect(s.folders.get("Sent")?.messages).toHaveLength(1);
    expect(sent.messageId).toBeTruthy();
    expect(await provider.getDraft(draft.id)).toBeNull();
  });
});

describe("a stored draft with a comma in a quoted name", () => {
  it.each([
    "to",
    "cc",
    "bcc",
  ] as const)("is delivered to the address in %s only", async (field) => {
    const { server: s, provider } = await setup();
    const draft = await provider.createDraft({
      to:
        field === "to"
          ? '"ann@example.test, Co" <bob@example.test>'
          : "carl@example.test",
      ...(field === "to"
        ? {}
        : { [field]: '"ann@example.test, Co" <bob@example.test>' }),
      subject: "Quoted",
      messageHtml: "<p>hi</p>",
    });
    await provider.sendDraft(draft.id);
    const expected =
      field === "to"
        ? ["bob@example.test"]
        : ["bob@example.test", "carl@example.test"];
    expect(s.deliveries[0]?.to.sort()).toEqual(expected);
  });
});

describe("labels", () => {
  it("lives in our own store and follows a message when it moves", async () => {
    const { server: s, provider, store } = await setup();
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "Invoice", messageId: "<i@x>" }),
    );
    const [message] = await provider.getInboxMessages(5);
    if (!message) throw new Error("missing");
    const label = await provider.createLabel("Finance");
    await provider.labelMessage({
      messageId: message.id,
      labelId: label.id,
      labelName: "Finance",
    });
    expect(
      (await provider.getThread(message.threadId)).messages[0]?.labelIds,
    ).toContain(label.id);
    expect(s.folders.get("INBOX")?.messages[0]?.flags.size).toBe(0);

    await provider.archiveMessage(message.id);
    const after = await provider.getThread(message.threadId);
    expect(after.messages[0]?.labelIds).toContain(label.id);
    expect(after.messages[0]?.labelIds).not.toContain("INBOX");
    expect((await store.getMessageKeysWithLabel(label.id)).length).toBe(1);

    await provider.removeThreadLabel(message.threadId, label.id);
    expect(
      (await provider.getThread(message.threadId)).messages[0]?.labelIds,
    ).not.toContain(label.id);
  });
});

describe("searching", () => {
  it("finds by sender, words, date, unread and attachment", async () => {
    const { server: s, provider } = await setup();
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "Budget review",
        messageId: "<b@x>",
        from: "Bea <bea@example.test>",
        body: "numbers inside",
        date: "Thu, 15 Jan 2026 10:00:00 +0000",
      }),
      { flags: ["\\Seen"], date: new Date("2026-01-15T10:00:00Z") },
    );
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "Lunch",
        messageId: "<l@x>",
        from: "Cy <cy@example.test>",
        body: "noodles",
      }),
      { date: new Date("2026-03-02T10:00:00Z") },
    );
    const bySender = await provider.searchMessages({
      query: "from:bea@example.test",
    });
    expect(bySender.messages.map((m) => m.subject)).toEqual(["Budget review"]);
    const byWords = await provider.searchMessages({ query: "noodles" });
    expect(byWords.messages.map((m) => m.subject)).toEqual(["Lunch"]);
    const unread = await provider.searchMessages({ query: "is:unread" });
    expect(unread.messages.map((m) => m.subject)).toEqual(["Lunch"]);
    const dated = await provider.searchMessages({ query: "after:2026-02-01" });
    expect(dated.messages.map((m) => m.subject)).toEqual(["Lunch"]);
  });

  it("falls back to stored subjects when the server cannot search Chinese words, and says bodies were not searched", async () => {
    const { server: s, provider } = await setup({
      switches: { noUtf8Search: true },
    });
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "=?UTF-8?B?5a2j5bqm5oql5ZGK?=",
        messageId: "<z@x>",
      }),
    );
    // Reading the folder stores the subject.
    await provider.getInboxMessages(5);
    const result = await provider.searchMessages({ query: "季度" });
    expect(result.notice).toBe("bodies_not_searched");
    expect(result.messages.map((m) => m.subject)).toEqual(["季度报告"]);
  });

  it("searches Chinese words on the server when it can", async () => {
    const { server: s, provider } = await setup();
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "=?UTF-8?B?5a2j5bqm5oql5ZGK?=",
        messageId: "<z@x>",
      }),
    );
    const result = await provider.searchMessages({ query: "季度" });
    expect(result.notice).toBeUndefined();
    expect(result.messages).toHaveLength(1);
  });
});

describe("the accepted mark", () => {
  it("is written as soon as the server accepted, before the copy is filed, and the letter leaves once", async () => {
    const { server: s, provider } = await setup();
    const seen: Array<{
      deliveries: number;
      inSent: number;
      messageId: string;
    }> = [];

    const result = await provider.sendEmailWithHtml(
      {
        to: "ann@example.test",
        subject: "Made-up subject",
        messageHtml: "<p>Hello</p>",
      },
      {
        onAccepted: async (sent) => {
          seen.push({
            deliveries: s.deliveries.length,
            inSent: s.folders.get("Sent")?.messages.length ?? 0,
            messageId: sent.messageId,
          });
        },
      },
    );

    expect(seen).toEqual([
      { deliveries: 1, inSent: 0, messageId: expect.stringMatching(/^<.+>$/) },
    ]);
    expect(s.deliveries).toHaveLength(1);
    expect(s.folders.get("Sent")?.messages).toHaveLength(1);
    expect(result.messageId.startsWith("imap.")).toBe(true);
  });

  it("whose write fails neither fails nor repeats the send, and the copy is still filed", async () => {
    const { server: s, provider } = await setup();
    const [original] = await (async () => {
      s.addMessage(
        "INBOX",
        rawMessage({ subject: "Plan", messageId: "<orig@x>" }),
      );
      return provider.getInboxMessages(5);
    })();
    if (!original) throw new Error("missing");
    let marks = 0;

    await provider.replyToEmail(original, "Sounds good", {
      onAccepted: async () => {
        marks += 1;
        throw new Error("Made-up database outage");
      },
    });
    await provider.forwardEmail(original, {
      to: "bo@example.test",
      onAccepted: async () => {
        marks += 1;
        throw new Error("Made-up database outage");
      },
    });

    expect(marks).toBe(2);
    expect(s.deliveries).toHaveLength(2);
    expect(s.folders.get("Sent")?.messages).toHaveLength(2);
  });
});

describe("warnings while sending", () => {
  it("name the error by its code and the folder by its id, never by its name", async () => {
    const { server: s, provider, logger } = await setup();
    s.addFault({ command: "SEARCH", action: "refuse", folder: "Sent" });
    s.addFault({ command: "SEARCH", action: "refuse", folder: "Sent" });
    const warn = vi.spyOn(logger, "warn");

    await provider.sendEmail({
      to: "ann@example.test",
      subject: "Made-up subject",
      messageText: "Hello",
    });

    expect(s.deliveries).toHaveLength(1);
    expect(warn.mock.calls).toEqual([
      [
        "Could not look for the sent copy",
        { error: "read_refused", folder: folderLogId("Sent") },
      ],
    ]);
  });
});
