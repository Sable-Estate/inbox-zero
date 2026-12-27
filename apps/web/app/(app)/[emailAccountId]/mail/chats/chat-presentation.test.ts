import { describe, expect, it } from "vitest";
import { chatMessageTokens } from "@/utils/messaging/chat-read/presentation";
import {
  chatLastLine,
  chatRowTime,
  countUnreadConversations,
  isChatTypingTarget,
  mergeChatPages,
  shouldChatRefresh,
} from "./chat-presentation";

const message = {
  id: "m1",
  senderId: "U1",
  senderName: "Lee",
  sentAt: "2026-12-25T09:30:00.000Z",
  text: "Good. I will tell the landlord.",
  permalink: null,
  threadId: null,
  isRead: false,
  isOwn: false,
};

describe("Messages list presentation", () => {
  it("prefixes another sender in a channel", () => {
    expect(chatLastLine(message, "CHANNEL")).toBe(
      "Lee: Good. I will tell the landlord.",
    );
  });
  it("prefixes own messages with You", () => {
    expect(chatLastLine({ ...message, isOwn: true }, "CHANNEL")).toBe(
      "You: Good. I will tell the landlord.",
    );
  });
  it("omits sender names in direct messages", () => {
    expect(chatLastLine(message, "DM")).toBe(message.text);
    expect(chatLastLine({ ...message, isOwn: true }, "DM")).toBe(message.text);
  });
  it("uses time today and weekday otherwise", () => {
    expect(
      chatRowTime(message.sentAt, new Date("2026-12-25T12:00:00Z")),
    ).toMatch(/9:30/);
    expect(
      chatRowTime(message.sentAt, new Date("2026-12-26T12:00:00Z")),
    ).toMatch(/Fri/);
  });
  it("counts unread conversations rather than messages", () => {
    expect(
      countUnreadConversations([
        { unreadCount: 4 },
        { unreadCount: 0 },
        { unreadCount: 1 },
      ]),
    ).toBe(2);
  });
});

describe("safe message formatting", () => {
  it("renders Slack marks as readable content", () => {
    expect(
      chatMessageTokens(
        "Hi <@U2> in <#C1|general>: *yes* <https://example.com|details>",
        new Map([["U2", "Priya"]]),
      ),
    ).toEqual([
      { type: "text", text: "Hi " },
      { type: "text", text: "Priya" },
      { type: "text", text: " in " },
      { type: "text", text: "#general" },
      { type: "text", text: ": " },
      { type: "bold", text: "yes" },
      { type: "text", text: " " },
      { type: "link", text: "details", href: "https://example.com" },
    ]);
  });
  it("uses someone for unknown people and neutralizes javascript links", () => {
    expect(
      chatMessageTokens("<@UNKNOWN> <javascript:alert(1)|open>", new Map()),
    ).toEqual([
      { type: "text", text: "someone" },
      { type: "text", text: " " },
      { type: "text", text: "open" },
    ]);
  });
  it("keeps script markup inert text", () => {
    const tokens = chatMessageTokens("<script>alert(1)</script>", new Map());
    expect(tokens.every((token) => token.type === "text")).toBe(true);
    expect(tokens.map((token) => token.text).join("")).toBe(
      "<script>alert(1)</script>",
    );
  });
});

describe("refresh and paging", () => {
  it("stops refresh while hidden", () => {
    expect(shouldChatRefresh(true)).toBe(0);
    expect(shouldChatRefresh(false)).toBe(30_000);
  });
  it("merges older and newest pages without loss or duplicates at tied seconds", () => {
    expect(
      mergeChatPages(
        [
          { ...message, id: "a" },
          { ...message, id: "b" },
        ],
        [
          { ...message, id: "b" },
          { ...message, id: "c" },
        ],
      ).map((m) => m.id),
    ).toEqual(["a", "b", "c"]);
  });
  it("never intercepts shortcuts while typing", () => {
    expect(
      isChatTypingTarget({ tagName: "INPUT", isContentEditable: false }),
    ).toBe(true);
    expect(
      isChatTypingTarget({ tagName: "DIV", isContentEditable: true }),
    ).toBe(true);
    expect(
      isChatTypingTarget({ tagName: "BUTTON", isContentEditable: false }),
    ).toBe(false);
  });
});
