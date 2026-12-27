// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isPhone: { value: false },
  pathname: { value: "/acc_1/contacts" },
  answers: {} as Record<string, unknown>,
  requested: [] as string[],
  push: vi.fn(),
  replace: vi.fn(),
  decide: vi.fn(),
  samePerson: vi.fn(),
  undo: vi.fn(),
  toastUndo: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname.value,
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "acc_1" }),
}));
vi.mock("../storage/use-is-phone", () => ({
  useIsPhone: () => mocks.isPhone.value,
}));
vi.mock("@/app/(app)/[emailAccountId]/storage/use-is-phone", () => ({
  useIsPhone: () => mocks.isPhone.value,
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ execute: vi.fn(), executeAsync: vi.fn() }),
}));
vi.mock("@/utils/actions/people", () => ({
  decideOpenItemAction: (...args: unknown[]) => mocks.decide(...args),
  decideSamePersonAction: (...args: unknown[]) => mocks.samePerson(...args),
}));
vi.mock("@/utils/actions/contact-linkedin", () => ({
  refuseContactLinkedinAction: () => undefined,
  setContactLinkedinAction: () => undefined,
  undoContactDecisionAction: (...args: unknown[]) => mocks.undo(...args),
}));
vi.mock("@/components/Toast", () => ({
  toastSuccess: vi.fn(),
  toastError: (...args: unknown[]) => mocks.toastError(...args),
  toastUndo: (...args: unknown[]) => mocks.toastUndo(...args),
}));
vi.mock("@/utils/error", () => ({
  captureException: vi.fn(),
  getActionErrorMessage: (error: { serverError?: string }) =>
    error.serverError ?? "Something went wrong",
}));

import { ContactsShell } from "./ContactsShell";
import { ContactPage } from "./ContactPage";

const fetcher = async (url: string) => {
  mocks.requested.push(url);
  const answer = mocks.answers[url];
  if (answer instanceof Error) throw answer;
  return answer;
};

function renderIn(ui: React.ReactNode) {
  return render(
    <NuqsTestingAdapter>
      <SWRConfig
        value={{ fetcher, dedupingInterval: 0, provider: () => new Map() }}
      >
        {ui}
      </SWRConfig>
    </NuqsTestingAdapter>,
  );
}

const ok = (data: unknown) => ({ status: "ok", data });
const rows = (people: unknown[], nextCursor: string | null = null) =>
  ok({ rows: people, nextCursor });
const ana = {
  id: "c1",
  name: "Ana Quill",
  address: "ana@example.test",
  lastDate: "2026-12-01T10:00:00Z",
};
const person = (over: Record<string, unknown> = {}) =>
  ok({
    id: "c1",
    name: "Ana Quill",
    names: ["A. Quill"],
    addresses: ["ana@example.test", "ana.work@example.test"],
    linkedin: null,
    projectsTab: true,
    ...over,
  });

beforeEach(() => {
  mocks.isPhone.value = false;
  mocks.pathname.value = "/acc_1/contacts";
  mocks.answers = {};
  mocks.requested = [];
  for (const fn of [
    mocks.push,
    mocks.replace,
    mocks.decide,
    mocks.samePerson,
    mocks.undo,
    mocks.toastUndo,
    mocks.toastError,
  ])
    fn.mockReset();
});
afterEach(cleanup);

describe("the list of people", () => {
  it("says it is loading, then shows each person with a small second line", async () => {
    mocks.answers["/api/user/people"] = rows([
      ana,
      { id: "c2", name: null, address: "bob@example.test", lastDate: null },
      { id: "c3", name: null, address: null, lastDate: null },
    ]);
    renderIn(<ContactsShell>page</ContactsShell>);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(await screen.findByText("Ana Quill")).toBeTruthy();
    expect(screen.getByText(/ana@example\.test/)).toBeTruthy();
    // No name: the address stands in, and an address book entry says so.
    expect(screen.getByText("bob@example.test")).toBeTruthy();
    expect(screen.getAllByText("In your address book")).toHaveLength(2);
    expect(screen.getByText("Unknown")).toBeTruthy();
  });

  it("says plainly when there are no people yet", async () => {
    mocks.answers["/api/user/people"] = rows([]);
    renderIn(<ContactsShell>page</ContactsShell>);
    expect(
      await screen.findByText(
        "People appear here once your mail has been read",
      ),
    ).toBeTruthy();
  });

  it("searches after a short wait and says when nothing was found", async () => {
    mocks.answers["/api/user/people"] = rows([ana]);
    mocks.answers["/api/user/people?q=zed"] = rows([]);
    renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    fireEvent.change(screen.getByLabelText("Search people"), {
      target: { value: "zed" },
    });
    expect(mocks.requested).not.toContain("/api/user/people?q=zed");
    expect(await screen.findByText("Nothing found")).toBeTruthy();
  });

  it("shows only automatic senders from the quiet chip", async () => {
    mocks.answers["/api/user/people"] = rows([ana]);
    mocks.answers["/api/user/people?automatic=1"] = rows([
      {
        id: "n1",
        name: "Shop news",
        address: "news@example.test",
        lastDate: null,
      },
    ]);
    renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    fireEvent.click(screen.getByRole("button", { name: "Automatic senders" }));
    expect(await screen.findByText("Shop news")).toBeTruthy();
    expect(screen.queryByText("Ana Quill")).toBeNull();
  });

  it("asks for more rows with the cursor it was given", async () => {
    mocks.answers["/api/user/people"] = rows([ana], "next-1");
    mocks.answers["/api/user/people?cursor=next-1"] = rows([
      {
        id: "c9",
        name: "Zoe Vale",
        address: "zoe@example.test",
        lastDate: null,
      },
    ]);
    renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Zoe Vale")).toBeTruthy();
  });

  it("says this page isn't available, and that contacts can't be reached with Try again", async () => {
    mocks.answers["/api/user/people"] = { status: "unavailable" };
    const first = renderIn(<ContactsShell>page</ContactsShell>);
    expect(await screen.findByText("This page isn't available")).toBeTruthy();
    first.unmount();

    mocks.answers["/api/user/people"] = { status: "unreachable" };
    renderIn(<ContactsShell>page</ContactsShell>);
    expect(
      await screen.findByText("Contacts can't be reached right now"),
    ).toBeTruthy();
    mocks.answers["/api/user/people"] = rows([ana]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Ana Quill")).toBeTruthy();
  });

  it("starts again from the top when the engine no longer knows the cursor", async () => {
    mocks.answers["/api/user/people"] = rows([ana], "old");
    mocks.answers["/api/user/people?cursor=old"] = { status: "restart" };
    renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    mocks.requested.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() =>
      expect(
        mocks.requested.filter((u) => u === "/api/user/people").length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getByText("Ana Quill")).toBeTruthy();
  });

  it("reads the list again when it is seen again, so what was unlinked meanwhile is gone", async () => {
    mocks.answers["/api/user/people"] = rows([ana]);
    const first = renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    first.unmount();
    mocks.answers["/api/user/people"] = rows([]);
    renderIn(<ContactsShell>page</ContactsShell>);
    expect(
      await screen.findByText(
        "People appear here once your mail has been read",
      ),
    ).toBeTruthy();
  });

  it("asks for the first page only a few times while it starts again after an old cursor", async () => {
    mocks.answers["/api/user/people"] = rows([ana], "old");
    mocks.answers["/api/user/people?cursor=old"] = { status: "restart" };
    renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    mocks.requested.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() =>
      expect(mocks.requested).toContain("/api/user/people?cursor=old"),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      mocks.requested.filter((url) => url === "/api/user/people?cursor=old"),
    ).toHaveLength(1);
  });

  it("does not open a person when Enter is pressed on Show more", async () => {
    mocks.answers["/api/user/people"] = rows([ana], "next-1");
    mocks.answers["/api/user/people?cursor=next-1"] = rows([]);
    renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    fireEvent.keyDown(screen.getByRole("button", { name: "Show more" }), {
      key: "Enter",
    });
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("moves with the arrows, opens with Enter, closes with Esc, and never while typing", async () => {
    mocks.pathname.value = "/acc_1/contacts/c1";
    mocks.answers["/api/user/people"] = rows([
      ana,
      {
        id: "c2",
        name: "Bob Reed",
        address: "bob@example.test",
        lastDate: null,
      },
    ]);
    renderIn(<ContactsShell>page</ContactsShell>);
    const first = await screen.findByText("Ana Quill");
    const second = screen.getByText("Bob Reed");
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second.closest("a"));
    fireEvent.keyDown(second, { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledWith("/acc_1/contacts/c2");
    mocks.push.mockClear();
    fireEvent.keyDown(second, { key: "Escape" });
    expect(mocks.push).toHaveBeenCalledWith("/acc_1/contacts");

    mocks.push.mockClear();
    const input = screen.getByLabelText("Search people");
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(input);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("starts at the top again when the search changes", async () => {
    mocks.answers["/api/user/people"] = rows([
      ana,
      {
        id: "c2",
        name: "Bob Reed",
        address: "bob@example.test",
        lastDate: null,
      },
    ]);
    mocks.answers["/api/user/people?q=re"] = rows([
      {
        id: "c3",
        name: "Cleo Reed",
        address: "cleo@example.test",
        lastDate: null,
      },
      {
        id: "c2",
        name: "Bob Reed",
        address: "bob@example.test",
        lastDate: null,
      },
    ]);
    renderIn(<ContactsShell>page</ContactsShell>);
    const first = await screen.findByText("Ana Quill");
    fireEvent.keyDown(first, { key: "ArrowDown" });
    fireEvent.change(screen.getByLabelText("Search people"), {
      target: { value: "re" },
    });
    const cleo = await screen.findByText("Cleo Reed");
    fireEvent.keyDown(cleo, { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledWith("/acc_1/contacts/c3");
  });

  it("on a phone shows first the list, then the page, and keeps buttons 44 px high", async () => {
    mocks.isPhone.value = true;
    mocks.answers["/api/user/people"] = rows([ana]);
    const list = renderIn(<ContactsShell>page</ContactsShell>);
    await screen.findByText("Ana Quill");
    expect(screen.queryByText("page")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Automatic senders" }).className,
    ).toContain("min-h-[44px]");
    list.unmount();

    mocks.pathname.value = "/acc_1/contacts/c1";
    renderIn(<ContactsShell>page</ContactsShell>);
    expect(screen.getByText("page")).toBeTruthy();
    expect(screen.queryByLabelText("Search people")).toBeNull();
  });
});

describe("a person's page", () => {
  const activity = {
    rows: [
      {
        key: "k1",
        kind: "email",
        title: "Harbor plan",
        date: "2026-12-01T10:00:00Z",
        direction: "from",
        conversation: "t1",
        open: { type: "internal", href: "/acc_1/mail?thread-id=t1" },
        inProject: null,
      },
      {
        key: "k2",
        kind: "email",
        title: "Harbor plan, copy",
        date: "2026-11-30T10:00:00Z",
        direction: "with",
        conversation: null,
        open: { type: "internal", href: "/acc_1/projects/p1?item=s1" },
        inProject: { id: "p1", name: "Harbor" },
      },
    ],
    nextCursor: null,
  };

  it("shows the name, other names, the addresses and what they have together", async () => {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok(activity);
    renderIn(<ContactPage contactId="c1" />);
    expect(await screen.findByText("Ana Quill")).toBeTruthy();
    expect(screen.getByText("A. Quill")).toBeTruthy();
    expect(screen.getByText("Addresses, same person")).toBeTruthy();
    expect(screen.getByText("ana.work@example.test")).toBeTruthy();
    expect(await screen.findByText("Harbor plan")).toBeTruthy();
    expect(screen.getByText(/From Ana/)).toBeTruthy();
    expect(screen.getByText(/With Ana/)).toBeTruthy();
    const copy = screen.getByText("Harbor plan, copy").closest("a");
    expect(copy?.getAttribute("href")).toBe("/acc_1/projects/p1?item=s1");
  });

  it("says Meeting in front of a coming date and only the date for one that has passed", async () => {
    const event = (key: string, title: string, date: string) => ({
      key,
      kind: "event",
      title,
      date,
      direction: "with",
      conversation: null,
      open: { type: "none" },
      inProject: null,
    });
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [
        event("e1", "Harbor review", "2099-03-01T10:00:00Z"),
        event("e2", "Dock walk", "2020-03-01T10:00:00Z"),
      ],
      nextCursor: null,
    });
    renderIn(<ContactPage contactId="c1" />);
    const coming = (await screen.findByText("Harbor review")).parentElement;
    const past = screen.getByText("Dock walk").parentElement;
    expect(coming?.textContent).toMatch(/With Ana · Meeting /);
    expect(past?.textContent).toMatch(/With Ana · /);
    expect(past?.textContent).not.toContain("Meeting");
  });

  it("changes the address to the new id of a person joined into another", async () => {
    mocks.answers["/api/user/people/old"] = person({ id: "new" });
    mocks.answers["/api/user/people/new/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    renderIn(<ContactPage contactId="old" />);
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith("/acc_1/contacts/new"),
    );
  });

  it("says one plain sentence in a tab with nothing, and names where files come from", async () => {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    mocks.answers["/api/user/people/c1/files"] = ok({
      rows: [],
      nextCursor: null,
    });
    renderIn(<ContactPage contactId="c1" />);
    expect(
      await screen.findByText("Nothing with this person yet."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(
      await screen.findByText(/attachments they sent you and files they own/),
    ).toBeTruthy();
  });

  it("says on the page that some shared items couldn't be loaded", async () => {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [],
      omitted: 2,
      nextCursor: null,
    });
    renderIn(<ContactPage contactId="c1" />);
    expect(
      await screen.findByText("Some shared items couldn't be loaded."),
    ).toBeTruthy();
  });

  it("links only web addresses and shows anything else as plain text", async () => {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [
        {
          key: "e1",
          kind: "file",
          title: "Web file",
          date: "2026-12-01T10:00:00Z",
          direction: "from",
          conversation: null,
          open: { type: "external", href: "https://files.example.test/a" },
          inProject: null,
        },
        {
          key: "e2",
          kind: "file",
          title: "Odd file",
          date: "2026-12-01T10:00:00Z",
          direction: "from",
          conversation: null,
          open: { type: "external", href: "javascript:alert(1)" },
          inProject: null,
        },
      ],
      nextCursor: null,
    });
    renderIn(<ContactPage contactId="c1" />);
    const web = await screen.findByText("Web file");
    expect(web.closest("a")?.getAttribute("href")).toBe(
      "https://files.example.test/a",
    );
    expect(screen.getByText("Odd file").closest("a")).toBeNull();
  });

  it("lets one tab fail without emptying the others", async () => {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok(activity);
    mocks.answers["/api/user/people/c1/emails"] = { status: "unreachable" };
    renderIn(<ContactPage contactId="c1" />);
    await screen.findByText("Harbor plan");
    fireEvent.click(screen.getByRole("tab", { name: "Emails" }));
    expect(
      await screen.findByText("Contacts can't be reached right now"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Everything" }));
    expect(await screen.findByText("Harbor plan")).toBeTruthy();
  });

  it("keeps the five tabs compact on a phone, and the row scrolls if they still don't fit", async () => {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    renderIn(<ContactPage contactId="c1" />);
    await screen.findByText("Ana Quill");
    const row = screen.getByRole("tablist");
    expect(row.className).toContain("overflow-x-auto");
    const open = screen.getByRole("tab", { name: "Open items" });
    expect(open.className).toContain("text-xs");
    expect(open.className).toContain("min-[430px]:text-sm");
  });

  it("brings the tab named in the address into view on a phone", async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent ?? "");
    };
    try {
      mocks.isPhone.value = true;
      mocks.answers["/api/user/people/c1"] = person();
      mocks.answers["/api/user/people/c1/open-items"] = ok([]);
      mocks.answers["/api/user/people/c1/emails"] = ok({
        rows: [],
        nextCursor: null,
      });
      render(
        <NuqsTestingAdapter searchParams={{ tab: "open" }}>
          <SWRConfig
            value={{ fetcher, dedupingInterval: 0, provider: () => new Map() }}
          >
            <ContactPage contactId="c1" />
          </SWRConfig>
        </NuqsTestingAdapter>,
      );
      await screen.findByText("Ana Quill");
      expect(scrolled).toEqual(["Open items"]);
      fireEvent.click(screen.getByRole("tab", { name: "Emails" }));
      await waitFor(() => expect(scrolled).toEqual(["Open items", "Emails"]));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("has no Projects tab without an organization", async () => {
    mocks.answers["/api/user/people/c1"] = person({ projectsTab: false });
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    renderIn(<ContactPage contactId="c1" />);
    await screen.findByText("Ana Quill");
    expect(screen.queryByRole("tab", { name: "Projects" })).toBeNull();
  });

  it("lists projects with their kind and a link", async () => {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    mocks.answers["/api/user/people/c1/projects"] = ok([
      { id: "p1", name: "Harbor", kind: "legal" },
    ]);
    renderIn(<ContactPage contactId="c1" />);
    await screen.findByText("Ana Quill");
    fireEvent.click(screen.getByRole("tab", { name: "Projects" }));
    const link = (await screen.findByText("Harbor")).closest("a");
    expect(link?.getAttribute("href")).toBe("/acc_1/projects/p1");
    expect(screen.getByText("Legal case")).toBeTruthy();
  });

  it("says this page isn't available for an unknown or another person's id", async () => {
    mocks.answers["/api/user/people/c1"] = { status: "unavailable" };
    renderIn(<ContactPage contactId="c1" />);
    expect(await screen.findByText("This page isn't available")).toBeTruthy();
  });

  it("says contacts can't be reached, and tries again", async () => {
    mocks.answers["/api/user/people/c1"] = { status: "unreachable" };
    renderIn(<ContactPage contactId="c1" />);
    await screen.findByText("Contacts can't be reached right now");
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Ana Quill")).toBeTruthy();
  });
});

describe("open items", () => {
  const items = [
    {
      thread: "t1",
      waitingOn: "me",
      title: "Send the plan",
      date: "2026-12-01T10:00:00Z",
      quiet: false,
    },
    {
      thread: "t2",
      waitingOn: "them",
      title: null,
      date: "2026-11-20T10:00:00Z",
      quiet: false,
    },
    {
      thread: "t3",
      waitingOn: "me",
      title: "Old thread",
      date: "2026-10-01T10:00:00Z",
      quiet: true,
    },
  ];
  async function openTab() {
    mocks.answers["/api/user/people/c1"] = person();
    mocks.answers["/api/user/people/c1/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    mocks.answers["/api/user/people/c1/open-items"] = ok(items);
    renderIn(<ContactPage contactId="c1" />);
    await screen.findByText("Ana Quill");
    fireEvent.click(screen.getByRole("tab", { name: "Open items" }));
    await screen.findByText("Waiting for you");
  }

  it("shows two groups, an unknown title as An email, quiet ones last", async () => {
    await openTab();
    expect(screen.getByText("Waiting for Ana")).toBeTruthy();
    expect(screen.getByText("An email")).toBeTruthy();
    const titles = screen
      .getAllByText(/Send the plan|Old thread/)
      .map((n) => n.textContent);
    expect(titles).toEqual(["Send the plan", "Old thread"]);
  });

  it("Done hides the item at once, sends the decision and offers Undo", async () => {
    mocks.decide.mockResolvedValue({ data: { decisionId: "d1" } });
    await openTab();
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    await waitFor(() => expect(screen.queryByText("Send the plan")).toBeNull());
    expect(mocks.decide).toHaveBeenCalledWith("acc_1", {
      action: "done",
      thread: "t1",
      contactId: "c1",
    });
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
  });

  it("disables the buttons of an item while its answer is on the way", async () => {
    let answer: (value: unknown) => void = () => undefined;
    mocks.decide.mockReturnValueOnce(
      new Promise((resolve) => (answer = resolve)),
    );
    await openTab();
    fireEvent.keyDown(
      screen.getAllByRole("button", { name: "More actions" })[0],
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByText("I'm waiting for them"));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalledTimes(1));
    const row = screen.getByText("Send the plan").closest("div") as HTMLElement;
    const done = within(row).getByRole("button", { name: "Done" });
    expect((done as HTMLButtonElement).disabled).toBe(true);
    expect(
      (
        within(row).getByRole("button", {
          name: "More actions",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(done);
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    answer({ data: { decisionId: "d1" } });
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        (
          within(
            screen.getByText("Send the plan").closest("div") as HTMLElement,
          ).getByRole("button", { name: "Done" }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
  });

  it("an Undo that comes too late says so", async () => {
    mocks.decide.mockResolvedValue({ data: { decisionId: "d1" } });
    mocks.undo.mockResolvedValue({
      serverError: "This has changed since; it cannot be undone.",
    });
    await openTab();
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.undo).toHaveBeenCalledWith("acc_1", { decisionId: "d1" });
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "This has changed since; it cannot be undone.",
    });
  });

  it("puts the item back when the decision was not taken", async () => {
    mocks.decide.mockResolvedValue({ serverError: "This could not be saved." });
    await openTab();
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(await screen.findByText("Send the plan")).toBeTruthy();
    expect(mocks.toastUndo).not.toHaveBeenCalled();
  });
});

describe("is this the same person", () => {
  const other = {
    contactId: "c9",
    name: "Ana Q. Quill",
    address: "ana.q@example.test",
  };
  async function openPage(samePerson: unknown = other, id = "c1") {
    mocks.answers["/api/user/people/c1"] = person({ samePerson });
    mocks.answers[`/api/user/people/${id}/timeline`] = ok({
      rows: [],
      nextCursor: null,
    });
    const view = renderIn(<ContactPage contactId="c1" />);
    await screen.findByText("Ana Quill");
    return view;
  }

  it("shows the other name and address under the details, with Yes and No", async () => {
    await openPage();
    expect(screen.getByText("Is this the same person?")).toBeTruthy();
    expect(
      screen.getByText(/Ana Q\. Quill · ana\.q@example\.test/),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Yes, same person" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "No" })).toBeTruthy();
  });

  it("shows nothing without a suggestion", async () => {
    await openPage(null);
    expect(screen.queryByText("Is this the same person?")).toBeNull();
  });

  it("Yes hides the card at once, sends the decision, offers Undo and reads the page again", async () => {
    mocks.samePerson.mockResolvedValue({ data: { decisionId: "d1" } });
    await openPage();
    const before = mocks.requested.filter(
      (u) => u === "/api/user/people/c1",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Yes, same person" }));
    await waitFor(() =>
      expect(screen.queryByText("Is this the same person?")).toBeNull(),
    );
    expect(mocks.samePerson).toHaveBeenCalledWith("acc_1", {
      action: "accept",
      contactId: "c1",
      otherId: "c9",
    });
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        mocks.requested.filter((u) => u === "/api/user/people/c1").length,
      ).toBeGreaterThan(before),
    );
  });

  it("No sends a refusal", async () => {
    mocks.samePerson.mockResolvedValue({ data: { decisionId: "d2" } });
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "No" }));
    await waitFor(() => expect(mocks.samePerson).toHaveBeenCalled());
    expect(mocks.samePerson.mock.calls[0][1].action).toBe("refuse");
  });

  it("two presses send one decision", async () => {
    mocks.samePerson.mockResolvedValue({ data: { decisionId: "d1" } });
    await openPage();
    const yes = screen.getByRole("button", { name: "Yes, same person" });
    fireEvent.click(yes);
    fireEvent.click(yes);
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    expect(mocks.samePerson).toHaveBeenCalledTimes(1);
  });

  it("brings the card back with the error when the answer is not saved", async () => {
    mocks.samePerson.mockResolvedValue({
      serverError: "This could not be saved.",
    });
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Yes, same person" }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "This could not be saved.",
    });
    expect(await screen.findByText("Is this the same person?")).toBeTruthy();
    expect(mocks.toastUndo).not.toHaveBeenCalled();
  });

  it("Undo brings the card back and goes to the id the page was on", async () => {
    mocks.samePerson.mockResolvedValue({ data: { decisionId: "d1" } });
    mocks.undo.mockResolvedValue({ data: undefined });
    const view = await openPage();
    // The page is joined into another id, so the address changes to it.
    mocks.answers["/api/user/people/c1"] = person({ id: "c9" });
    mocks.answers["/api/user/people/c9/timeline"] = ok({
      rows: [],
      nextCursor: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Yes, same person" }));
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith("/acc_1/contacts/c9"),
    );
    // The address really changed.
    window.history.pushState({}, "", "/acc_1/contacts/c9");
    view.rerender(
      <NuqsTestingAdapter>
        <SWRConfig
          value={{ fetcher, dedupingInterval: 0, provider: () => new Map() }}
        >
          <ContactPage contactId="c9" />
        </SWRConfig>
      </NuqsTestingAdapter>,
    );
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.undo).toHaveBeenCalledWith("acc_1", { decisionId: "d1" });
    expect(mocks.replace).toHaveBeenCalledWith("/acc_1/contacts/c1");
  });

  it("an Undo that comes too late says so", async () => {
    mocks.samePerson.mockResolvedValue({ data: { decisionId: "d1" } });
    mocks.undo.mockResolvedValue({
      serverError: "This has changed since; it cannot be undone.",
    });
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "No" }));
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "This has changed since; it cannot be undone.",
    });
  });

  it("keeps the buttons 44 px high on a phone", async () => {
    mocks.isPhone.value = true;
    await openPage();
    for (const name of ["Yes, same person", "No"])
      expect(screen.getByRole("button", { name }).className).toContain(
        "min-h-[44px]",
      );
  });
});
