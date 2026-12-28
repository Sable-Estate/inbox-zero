import { describe, expect, it } from "vitest";
import {
  imapMark,
  isImapKeptOut,
  mapImapMessage,
} from "@/utils/engine/mail/imap-map";
import type { ParsedMessage } from "@/utils/types";

function message(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "m1",
    threadId: "t1",
    historyId: "",
    snippet: "",
    subject: "Quarterly plan",
    date: "2026-03-01T10:00:00.000Z",
    internalDate: "2026-03-01T10:00:00.000Z",
    inline: [],
    labelIds: ["INBOX"],
    headers: {
      from: "Ana Example <ana@example.test>",
      to: "me@example.test",
      cc: "kim@example.test",
      bcc: "hidden@example.test",
      subject: "Quarterly plan",
      date: "2026-03-01T10:00:00.000Z",
      "message-id": "<a@example.test>",
      references: "<x@example.test> <y@example.test>",
    },
    attachments: [
      {
        attachmentId: "1",
        filename: "plan.pdf",
        mimeType: "application/pdf",
        size: 10,
        headers: {} as never,
      },
    ],
    ...overrides,
  };
}

describe("mapImapMessage", () => {
  it("makes the mail item and one item per attachment, without body or Bcc", () => {
    const mapped = mapImapMessage({ message: message(), version: 5 });
    expect(mapped.files).toBe(1);
    const [mail, file] = mapped.items;
    expect(mail.container).toEqual({ thread: "t1", folder: "inbox" });
    expect(mail.links?.references).toEqual([
      "<x@example.test>",
      "<y@example.test>",
    ]);
    expect(mail.people?.some((p) => p.role === "bcc")).toBe(false);
    expect(file.title).toBe("plan.pdf");
    expect(JSON.stringify(mapped)).not.toContain("hidden@example.test");
  });

  it("takes the Bcc only for sent mail when the engine asks for it", () => {
    const sent = message({ labelIds: ["SENT"] });
    const withBcc = mapImapMessage({ message: sent, version: 1, bcc: true });
    expect(withBcc.items[0].people?.some((p) => p.role === "bcc")).toBe(true);
    expect(withBcc.mark).toBe("sent|b");
    expect(imapMark(sent)).toBe("sent");
  });

  it("marks list mail as bulk only when asked", () => {
    const list = message({
      headers: {
        ...message().headers,
        "list-unsubscribe": "<mailto:u@x.test>",
      },
    });
    expect(mapImapMessage({ message: list, version: 1 }).items[0].bulk).toBe(
      undefined,
    );
    expect(
      mapImapMessage({ message: list, version: 1, bulk: true }).items[0].bulk,
    ).toBe(true);
  });

  it("leaves out spam, trash and drafts", () => {
    expect(isImapKeptOut(message({ labelIds: ["TRASH"] }))).toBe(true);
    expect(isImapKeptOut(message({ labelIds: ["SPAM"] }))).toBe(true);
    expect(isImapKeptOut(message())).toBe(false);
  });
});
