import { describe, expect, it } from "vitest";
import type { SearchItem } from "@/utils/search/search-everything";
import { searchItemOpenTarget } from "./search-open";

function emailItem(
  locations: SearchItem["open"] & { kind: "email" },
): SearchItem {
  return {
    kind: "email",
    id: "m1",
    account: locations.locations[0]?.account ?? "",
    accounts: locations.locations.map((location) => location.account),
    title: "Harbor lease",
    people: [],
    date: null,
    snippet: "",
    threadId: "t1",
    open: locations,
  };
}

const workLocation = {
  emailAccountId: "account-work",
  account: "work@example.com",
  messageId: "m1",
  threadId: "t1",
};
const homeLocation = {
  emailAccountId: "account-home",
  account: "home@example.com",
  messageId: "m1-home",
  threadId: "t1",
};

describe("searchItemOpenTarget", () => {
  it("opens an email in the mail screen of its mailbox", () => {
    const item = emailItem({
      kind: "email",
      emailAccountId: "account-work",
      messageId: "m1",
      threadId: "t1",
      locations: [workLocation],
    });
    expect(searchItemOpenTarget(item, "account-work")).toEqual({
      type: "internal",
      href: "/account-work/mail?thread-id=t1",
    });
  });

  it("opens an item in two mailboxes in the active one", () => {
    const item = emailItem({
      kind: "email",
      emailAccountId: "account-work",
      messageId: "m1",
      threadId: "t1",
      locations: [workLocation, homeLocation],
    });
    expect(searchItemOpenTarget(item, "account-home")).toEqual({
      type: "internal",
      href: "/account-home/mail?thread-id=t1",
    });
  });

  it("opens an item in two mailboxes in the first when none is active", () => {
    const item = emailItem({
      kind: "email",
      emailAccountId: "account-work",
      messageId: "m1",
      threadId: "t1",
      locations: [workLocation, homeLocation],
    });
    expect(searchItemOpenTarget(item, "account-other")).toEqual({
      type: "internal",
      href: "/account-work/mail?thread-id=t1",
    });
  });

  it("opens a message at its conversation address", () => {
    const item: SearchItem = {
      kind: "chat",
      id: "c1",
      account: "Slack",
      accounts: ["Slack"],
      title: "Project room",
      people: [],
      date: null,
      snippet: "",
      threadId: "conversation-1",
      open: {
        kind: "chat",
        emailAccountId: "account-work",
        provider: "SLACK",
        conversationId: "conversation-1",
        messageId: "c1",
      },
    };
    expect(searchItemOpenTarget(item, "account-work")).toEqual({
      type: "internal",
      href: "/account-work/mail/chats?conversationId=conversation-1",
    });
  });

  it("opens a file at its address in a new tab", () => {
    const item: SearchItem = {
      kind: "file",
      id: "f1",
      account: "Drive",
      accounts: ["Drive"],
      title: "Lease.pdf",
      people: [],
      date: null,
      snippet: "",
      threadId: null,
      open: {
        kind: "file",
        emailAccountId: "account-work",
        fileId: "f1",
        source: "drive",
        url: "https://files.example.com/lease.pdf",
        folder: "Harbor lease",
      },
    };
    expect(searchItemOpenTarget(item, "account-work")).toEqual({
      type: "external",
      href: "https://files.example.com/lease.pdf",
    });
  });

  it("shows the folder and nothing clickable for a file without an address", () => {
    const item: SearchItem = {
      kind: "file",
      id: "f1",
      account: "Drive",
      accounts: ["Drive"],
      title: "Lease.pdf",
      people: [],
      date: null,
      snippet: "",
      threadId: null,
      open: {
        kind: "file",
        emailAccountId: "account-work",
        fileId: "f1",
        source: "drive",
        url: null,
        folder: "Harbor lease",
      },
    };
    expect(searchItemOpenTarget(item, "account-work")).toEqual({
      type: "none",
      folder: "Harbor lease",
    });
  });
});
