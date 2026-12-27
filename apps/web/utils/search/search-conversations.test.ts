import { describe, expect, it } from "vitest";
import type { SearchItem } from "@/utils/search/search-everything";
import { collapseEmailConversations } from "./search-conversations";

function mail(
  id: string,
  date: string | null,
  conversation?: string,
  threadId = `thread-${id}`,
  emailAccountId = "account-work",
): SearchItem {
  return {
    kind: "email",
    id,
    account: "work@example.com",
    accounts: ["work@example.com"],
    title: `Mail ${id}`,
    people: [],
    date,
    snippet: "",
    threadId,
    conversation,
    open: {
      kind: "email",
      emailAccountId,
      messageId: id,
      threadId,
      locations: [
        {
          emailAccountId,
          account: "work@example.com",
          messageId: id,
          threadId,
        },
      ],
    },
  };
}

function chat(id: string): SearchItem {
  return {
    kind: "chat",
    id,
    account: "Slack",
    accounts: ["Slack"],
    title: "Room",
    people: [],
    date: null,
    snippet: "",
    threadId: "c",
    open: {
      kind: "chat",
      emailAccountId: "account-work",
      provider: "SLACK",
      conversationId: "c",
      messageId: id,
    },
  };
}

describe("collapseEmailConversations", () => {
  it("shows a conversation once, as its newest matching mail, with how many match", () => {
    const rows = collapseEmailConversations([
      mail("a1", "2026-12-01T10:00:00.000Z", undefined, "t1"),
      mail("a2", "2026-12-03T10:00:00.000Z", undefined, "t1"),
      mail("a3", "2026-12-02T10:00:00.000Z", undefined, "t1"),
      mail("b1", "2026-12-02T10:00:00.000Z", undefined, "t2"),
    ]);
    expect(rows.map((row) => [row.item.id, row.mailCount])).toEqual([
      ["a2", 3],
      ["b1", 1],
    ]);
  });

  it("keeps the place of the first row of each conversation", () => {
    const rows = collapseEmailConversations([
      mail("b1", "2026-12-02T10:00:00.000Z", undefined, "t2"),
      mail("a1", "2026-12-01T10:00:00.000Z", undefined, "t1"),
      mail("b2", "2026-12-04T10:00:00.000Z", undefined, "t2"),
    ]);
    expect(rows.map((row) => row.item.id)).toEqual(["b2", "a1"]);
  });

  it("joins mails by the conversation key when there is one", () => {
    const rows = collapseEmailConversations([
      mail("a1", "2026-12-01T10:00:00.000Z", "<key@example>", "t1"),
      mail("a2", "2026-12-02T10:00:00.000Z", "<key@example>", "t9"),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].mailCount).toBe(2);
  });

  it("does not join the same thread id in two mailboxes", () => {
    const rows = collapseEmailConversations([
      mail("a1", "2026-12-01T10:00:00.000Z", undefined, "t1", "account-work"),
      mail("a2", "2026-12-02T10:00:00.000Z", undefined, "t1", "account-home"),
    ]);
    expect(rows).toHaveLength(2);
  });

  it("leaves other kinds alone and treats a mail without a date as oldest", () => {
    const rows = collapseEmailConversations([
      chat("c1"),
      mail("a1", null, undefined, "t1"),
      mail("a2", "2026-12-01T10:00:00.000Z", undefined, "t1"),
    ]);
    expect(rows.map((row) => [row.item.id, row.mailCount])).toEqual([
      ["c1", 1],
      ["a2", 2],
    ]);
  });

  it("keeps both mailboxes of a conversation found in two own mailboxes", () => {
    const rows = collapseEmailConversations([
      {
        ...mail("a1", "2026-12-01T10:00:00.000Z", "<key@example>", "t1"),
        account: "work@example.com",
        accounts: ["work@example.com"],
      },
      {
        ...mail(
          "h1",
          "2026-12-02T10:00:00.000Z",
          "<key@example>",
          "t7",
          "account-home",
        ),
        account: "home@example.com",
        accounts: ["home@example.com"],
      },
    ]);
    expect(rows).toHaveLength(1);
    const { item } = rows[0];
    expect(item.id).toBe("h1");
    expect(item.accounts).toEqual(["home@example.com", "work@example.com"]);
    expect(
      item.open.kind === "email" &&
        item.open.locations.map((loc) => loc.emailAccountId).sort(),
    ).toEqual(["account-home", "account-work"]);
  });

  it("does not repeat a mailbox location when two mails of one thread match", () => {
    const rows = collapseEmailConversations([
      mail("a1", "2026-12-01T10:00:00.000Z", "<key@example>", "t1"),
      mail("a2", "2026-12-02T10:00:00.000Z", "<key@example>", "t1"),
    ]);
    const open = rows[0].item.open;
    expect(open.kind === "email" && open.locations).toHaveLength(2);
  });
});
