import { describe, expect, it } from "vitest";
import {
  getAppNavigation,
  getMoreItems,
  isAppNavigationActive,
  markActiveItems,
  showsMobileCompose,
} from "./app-navigation";

const flags = {
  chatRead: true,
  cleaner: true,
  integrations: true,
  meetingBriefs: true,
  meetingRecorder: true,
  smartFiling: true,
  google: true,
  feedback: true,
  hasOrganization: true,
  workflows: false,
  projects: true,
  contacts: true,
};

describe("shared app navigation", () => {
  it("keeps the main order, Today first, and hides every unbuilt destination", () => {
    expect(
      getAppNavigation("account-1", flags).map((item) => item.name),
    ).toEqual(["Today", "Emails", "Messages", "Files", "Projects", "More"]);
    expect(
      getAppNavigation("account-1", { ...flags, chatRead: false }).map(
        (item) => item.name,
      ),
    ).toEqual(["Today", "Emails", "Files", "Projects", "More"]);
    const visibleNames = [
      ...getAppNavigation("account-1", flags),
      ...getMoreItems("account-1", flags),
    ].map((item) => item.name);
    for (const name of ["Calendar", "Workflows", "Iris"])
      expect(visibleNames).not.toContain(name);
  });

  it("lists Workflows under More, never in the main menu, only while the engine is on", () => {
    expect(getMoreItems("account-1", flags).map((i) => i.name)).not.toContain(
      "Workflows",
    );
    const on = { ...flags, workflows: true };
    expect(getMoreItems("account-1", on)).toContainEqual(
      expect.objectContaining({
        name: "Workflows",
        href: "/account-1/workflows",
      }),
    );
    expect(getAppNavigation("account-1", on).map((i) => i.name)).not.toContain(
      "Workflows",
    );
    expect(
      isAppNavigationActive(
        getAppNavigation("account-1", on).at(-1)!,
        "/account-1/workflows/abc",
      ),
    ).toBe(true);
  });

  it("shows Projects only where the server says so, in the menu and under More", () => {
    const off = { ...flags, projects: false };
    expect(
      getAppNavigation("account-1", off).map((item) => item.name),
    ).not.toContain("Projects");
    expect(
      getMoreItems("account-1", off).map((item) => item.name),
    ).not.toContain("Projects");
    expect(
      getAppNavigation("account-1", flags).find(
        (item) => item.name === "Projects",
      ),
    ).toMatchObject({ href: "/account-1/projects" });
    expect(
      getMoreItems("account-1", flags).find((item) => item.name === "Projects"),
    ).toMatchObject({ href: "/account-1/projects" });
  });

  it("shows Contacts under More only where the server says so, never in the main menu", () => {
    expect(
      getAppNavigation("account-1", flags).map((item) => item.name),
    ).not.toContain("Contacts");
    expect(
      getMoreItems("account-1", flags).find((item) => item.name === "Contacts"),
    ).toMatchObject({ href: "/account-1/contacts" });
    expect(
      getMoreItems("account-1", { ...flags, contacts: false }).map(
        (item) => item.name,
      ),
    ).not.toContain("Contacts");
    const contacts = getMoreItems("account-1", flags).find(
      (item) => item.name === "Contacts",
    );
    expect(contacts?.description?.message).toBe(
      "People, across all your mailboxes",
    );
  });

  it("opens Today at its own page and marks it active there only", () => {
    const today = getAppNavigation("account-1", flags)[0];
    expect(today).toMatchObject({ name: "Today", href: "/account-1/today" });
    expect(isAppNavigationActive(today, "/account-1/today")).toBe(true);
    expect(isAppNavigationActive(today, "/account-1/mail")).toBe(false);
  });

  it("puts Outputs under More, not in the main menu", () => {
    expect(
      getAppNavigation("account-1", flags).map((item) => item.name),
    ).not.toContain("Outputs");
    expect(
      getMoreItems("account-1", flags).find((item) => item.name === "Outputs"),
    ).toMatchObject({ href: "/account-1/outputs" });
  });

  it("moves existing destinations to More without losing feature conditions", () => {
    const names = getMoreItems("account-1", flags).map((item) => item.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "Outputs",
        "Rules and assistant",
        "Clean up",
        "Email habits",
        "Meetings",
        "Meeting briefs",
        "Calendar connections",
        "Filing rules",
        "Channels",
        "Integrations",
        "Settings",
        "Feedback",
        "Cold Email Blocker",
      ]),
    );
    expect(
      getMoreItems("account-1", {
        ...flags,
        meetingRecorder: false,
        meetingBriefs: false,
        integrations: false,
        cleaner: false,
        google: false,
        feedback: false,
      }).map((item) => item.name),
    ).not.toEqual(
      expect.arrayContaining([
        "Meetings",
        "Meeting briefs",
        "Integrations",
        "Cold Email Blocker",
        "Premium",
        "Feedback",
      ]),
    );
    expect(
      getMoreItems("account-1", { ...flags, smartFiling: false }).map(
        (item) => item.name,
      ),
    ).not.toContain("Filing rules");
  });

  it("offers Feedback only where feedback is set up", () => {
    const names = (feedback: boolean) =>
      getMoreItems("account-1", { ...flags, feedback }).map(
        (item) => item.name,
      );
    expect(names(true)).toContain("Feedback");
    expect(names(false)).not.toContain("Feedback");
  });

  it.each([
    "Premium",
    "Refer a Friend",
    "Help Center",
    "Install extension",
    "Get the app",
  ])("does not offer %s in the main menu or More", (name) => {
    expect(
      getAppNavigation("account-1", flags).map((item) => item.name),
    ).not.toContain(name);
    expect(
      getMoreItems("account-1", flags).map((item) => item.name),
    ).not.toContain(name);
  });

  it("shows Discussions only for team members and carries its unread count", () => {
    expect(
      getMoreItems("account-1", flags).map((item) => item.name),
    ).not.toContain("Discussions");

    const withoutUnread = getMoreItems("account-1", flags, {
      hasTeam: true,
      unreadCount: 0,
    });
    expect(
      withoutUnread.find((item) => item.name === "Discussions"),
    ).toMatchObject({
      href: "/shared",
      count: 0,
    });
    expect(
      getAppNavigation("account-1", flags, { discussions: 0 }).find(
        (item) => item.name === "More",
      )?.showUnreadIndicator,
    ).toBe(false);

    const withUnread = getMoreItems("account-1", flags, {
      hasTeam: true,
      unreadCount: 3,
    });
    expect(
      withUnread.find((item) => item.name === "Discussions"),
    ).toMatchObject({
      href: "/shared",
      count: 3,
    });
    expect(
      getAppNavigation("account-1", flags, { discussions: 3 }).find(
        (item) => item.name === "More",
      )?.showUnreadIndicator,
    ).toBe(true);
  });

  it.each([
    ["/account-1/mail", "Emails"],
    ["/account-1/mail?type=label&labelId=x", "Emails"],
    ["/account-1/mail/label", "Emails"],
    ["/account-1/mail/chats", "Messages"],
    ["/account-1/mail/chats/conversation-1", "Messages"],
    ["/account-1/storage", "Files"],
    ["/account-1/storage/folder-1", "Files"],
    ["/account-1/more", "More"],
    ["/account-1/contacts/c1", "More"],
    ["/account-1/drive", "More"],
    ["/account-1/settings", "More"],
    ["/account-1/search", null],
  ])("marks %s as %s", (path, expected) => {
    const items = getAppNavigation("account-1", flags);
    expect(
      items
        .filter((item) => isAppNavigationActive(item, path))
        .map((item) => item.name),
    ).toEqual(expected ? [expected] : []);
  });

  it("highlights exactly one item on a page that is in the menu and under More", () => {
    const items = getAppNavigation("account-1", flags);
    for (const path of [
      "/account-1/projects",
      "/account-1/projects/p1",
      "/account-1/mail",
      "/account-1/storage",
    ])
      expect(
        items.filter((item) => isAppNavigationActive(item, path)).length,
      ).toBe(1);
    expect(
      items.find((item) => isAppNavigationActive(item, "/account-1/projects"))
        ?.name,
    ).toBe("Projects");
  });

  it("gives a page to More when the bar drawn has no item for it", () => {
    const bar = getAppNavigation("account-1", flags).filter(
      (item) => item.name !== "Projects",
    );
    const names = bar.map((item) => item.name);
    expect(
      bar
        .filter((item) =>
          isAppNavigationActive(item, "/account-1/projects", names),
        )
        .map((item) => item.name),
    ).toEqual(["More"]);
  });

  it.each([
    ["/account-1/today", true],
    ["/account-1/mail", true],
    ["/account-1/mail?type=sent", true],
    ["/account-1/mail/chats", false],
    ["/account-1/more", false],
    ["/account-1/settings", false],
    ["/account-1/storage", false],
    ["/account-1/projects", false],
  ])("shows the phone compose button on %s: %s", (path, expected) => {
    expect(showsMobileCompose(path)).toBe(expected);
  });

  it("marks only the more specific row when a screen has its own menu", () => {
    const items = getAppNavigation("account-1", flags);
    expect(
      markActiveItems(items, "/account-1/mail", ["Emails"]).filter(
        (item) => item.active,
      ),
    ).toEqual([]);
    expect(
      markActiveItems(items, "/account-1/mail").filter((item) => item.active),
    ).toHaveLength(1);
  });
});
