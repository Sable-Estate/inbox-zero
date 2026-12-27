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

  it("opens the matching mail and remembers the search it came from", () => {
    const item = emailItem({
      kind: "email",
      emailAccountId: "account-work",
      messageId: "m1",
      threadId: "t1",
      locations: [workLocation],
    });
    const target = searchItemOpenTarget(
      item,
      "account-work",
      "/account-work/search?q=lease&kind=email",
    );
    expect(target).toEqual({
      type: "internal",
      href: "/account-work/mail?thread-id=t1&message-id=m1&back=%2Faccount-work%2Fsearch%3Fq%3Dlease%26kind%3Demail",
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

  function eventItem(url: string | null): SearchItem {
    return {
      kind: "event",
      id: "ev1",
      account: "work@example.com",
      accounts: ["work@example.com"],
      title: "Harbor lease review",
      people: [],
      date: "2026-03-10T10:00:00.000Z",
      snippet: "",
      threadId: null,
      open: { kind: "event", emailAccountId: "account-work", url },
      event: {
        start: "2026-03-10T10:00:00.000Z",
        end: "2026-03-10T11:00:00.000Z",
        allDay: false,
        place: null,
      },
    };
  }

  it.each([
    "https://outlook.office.com/calendar/item/made-up",
    "https://outlook.office365.com/calendar/item/made-up",
    "https://outlook.live.com/calendar/0/deeplink/made-up",
  ])("an event opens its own calendar link in a new tab: %s", (url) => {
    expect(searchItemOpenTarget(eventItem(url), "account-work")).toEqual({
      type: "external",
      href: url,
    });
  });

  it.each([
    [
      "https://calendar.google.com/calendar/event?eid=made-up",
      "https://calendar.google.com/calendar/event?eid=made-up&action=VIEW",
    ],
    [
      "https://www.google.com/calendar/event?eid=made-up&action=EDIT",
      "https://www.google.com/calendar/event?eid=made-up&action=VIEW",
    ],
  ])("a Google event opens to look at, not to edit: %s", (url, href) => {
    expect(searchItemOpenTarget(eventItem(url), "account-work")).toEqual({
      type: "external",
      href,
    });
  });

  it.each([
    null,
    "",
    "http://calendar.google.com/calendar/event?eid=made-up",
    "https://evil.example/calendar/event?eid=made-up",
    "https://calendar.google.com.evil.example/event",
    "https://www.google.com/mail/event?eid=made-up",
    "https://outlook.office.com/mail/id/made-up",
    "javascript:alert(1)",
    "data:text/html,made-up",
    "not a url",
  ])("a link that is not https or another site is no link: %s", (url) => {
    expect(searchItemOpenTarget(eventItem(url), "account-work")).toEqual({
      type: "none",
      folder: null,
    });
  });
});
