// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchStreamLine } from "@/app/api/search/route";
import type {
  SearchItem,
  SearchSourceStatus,
} from "@/utils/search/search-everything";
import { SearchScreen } from "./SearchScreen";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  toastError: vi.fn(),
  getAccountLinkingUrl: vi.fn(),
  redirectToSafeUrl: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({
    data: {
      emailAccounts: [
        {
          id: "account-work",
          email: "work@example.com",
          name: "Work",
          image: null,
          account: { disconnectedAt: null },
        },
        {
          id: "account-home",
          email: "home@example.com",
          name: "Personal",
          image: null,
          account: { disconnectedAt: null },
        },
      ],
    },
  }),
}));
vi.mock("@/components/Toast", () => ({ toastError: mocks.toastError }));
vi.mock("@/utils/account-linking", () => ({
  getAccountLinkingUrl: mocks.getAccountLinkingUrl,
}));
vi.mock("@/utils/redirect", () => ({
  redirectToSafeUrl: mocks.redirectToSafeUrl,
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
  Plural: ({
    value,
    one,
    other,
  }: {
    value: number;
    one: string;
    other: string;
  }) => (value === 1 ? one : other).replace("#", String(value)),
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce(
        (acc, part, index) => acc + part + String(values[index] ?? ""),
        "",
      ),
  }),
}));

function emailItem(
  id: string,
  title: string,
  date = "2026-12-20T10:00:00.000Z",
): SearchItem {
  return {
    kind: "email",
    id,
    account: "work@example.com",
    accounts: ["work@example.com"],
    title,
    people: ["dana@example.com"],
    date,
    snippet: "A line of text",
    threadId: `thread-${id}`,
    open: {
      kind: "email",
      emailAccountId: "account-work",
      messageId: id,
      threadId: `thread-${id}`,
      locations: [
        {
          emailAccountId: "account-work",
          account: "work@example.com",
          messageId: id,
          threadId: `thread-${id}`,
        },
      ],
    },
  };
}

function fileItem(id: string): SearchItem {
  return {
    kind: "file",
    id,
    account: "Drive",
    accounts: ["Drive"],
    title: "Lease.pdf",
    people: [],
    date: null,
    snippet: "Harbor lease",
    threadId: null,
    open: {
      kind: "file",
      emailAccountId: "account-work",
      fileId: id,
      source: "drive",
      url: "https://files.example.com/lease.pdf",
      folder: "Harbor lease",
    },
  };
}

function status(
  overrides: Partial<SearchSourceStatus> = {},
): SearchSourceStatus {
  return {
    id: "mail:account-work",
    kind: "mail",
    label: "work@example.com",
    emailAccountId: "account-work",
    state: "ok",
    count: 1,
    hasMore: false,
    ...overrides,
  };
}

function sourceLine(
  source: SearchSourceStatus,
  items: SearchItem[],
): SearchStreamLine {
  return {
    type: "source",
    source,
    items,
    merged: [],
    totals: { itemsSoFar: items.length, sourcesDone: 1, sourcesTotal: 2 },
  };
}

function doneLine(
  items: SearchItem[],
  sources: SearchSourceStatus[],
): SearchStreamLine {
  return {
    type: "done",
    items,
    sources,
    totals: {
      totalItems: items.length,
      sourcesTotal: sources.length,
      sourcesDone: sources.length,
      sourcesOk: sources.filter((source) => source.state === "ok").length,
      hasMore: false,
    },
  };
}

function streamResponse(lines: SearchStreamLine[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const line of lines) {
          controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
        }
        controller.close();
      },
    }),
    { status: 200 },
  );
}

// The first lines at once, the rest when released.
function gatedStream(first: SearchStreamLine[], rest: SearchStreamLine[]) {
  const encoder = new TextEncoder();
  let release = () => {};
  const response = new Response(
    new ReadableStream({
      start(controller) {
        for (const line of first)
          controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
        release = () => {
          for (const line of rest)
            controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
          controller.close();
        };
      },
    }),
    { status: 200 },
  );
  return { response, release: () => release() };
}

function renderScreen(searchParams: string) {
  return render(
    <NuqsTestingAdapter searchParams={searchParams} hasMemory>
      <SearchScreen emailAccountId="account-work" />
    </NuqsTestingAdapter>,
  );
}

describe("SearchScreen", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("the address brings back the same search", async () => {
    const items = [emailItem("a1", "Harbor lease")];
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([sourceLine(sources[0], items), doneLine(items, sources)]),
    );
    renderScreen("?q=lease+from%3Adana&kind=email&accounts=account-work");
    await waitFor(() => {
      expect(mocks.fetch).toHaveBeenCalledWith(
        "/api/search?text=lease&person=dana&emailAccountId=account-work",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText("Harbor lease")).toBeTruthy();
    });
  });

  it("opens each own mailbox of one conversation from its row", async () => {
    const base = emailItem("a1", "Harbor lease");
    const item: SearchItem = {
      ...base,
      accounts: ["work@example.com", "home@example.com"],
      open: {
        kind: "email",
        emailAccountId: "account-work",
        messageId: "a1",
        threadId: "thread-a1",
        locations: [
          {
            emailAccountId: "account-work",
            account: "work@example.com",
            messageId: "a1",
            threadId: "thread-a1",
          },
          {
            emailAccountId: "account-home",
            account: "home@example.com",
            messageId: "h1",
            threadId: "thread-h1",
          },
          {
            emailAccountId: "account-home",
            account: "home@example.com",
            messageId: "h2",
            threadId: "thread-h1",
          },
        ],
      },
    };
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [item]),
        doneLine([item], sources),
      ]),
    );
    renderScreen("q=lease");
    const other = await screen.findByRole("link", { name: "home@example.com" });
    expect(
      screen.getAllByRole("link", { name: "home@example.com" }),
    ).toHaveLength(1);
    expect(other.getAttribute("href")).toContain("/account-home/mail?");
    expect(other.getAttribute("href")).toContain("thread-id=thread-h1");
  });

  it("announces the count, keeps row order, and shows a title with HTML as text", async () => {
    const a1 = emailItem("a1", "<b>Harbor</b> & more");
    const a2 = emailItem("a2", "Second subject");
    const chat: SearchItem = {
      kind: "chat",
      id: "c1",
      account: "Slack",
      accounts: ["Slack"],
      title: "Project room",
      people: [],
      date: null,
      snippet: "Marlow called.",
      threadId: "conversation-1",
      open: {
        kind: "chat",
        emailAccountId: "account-work",
        provider: "SLACK",
        conversationId: "conversation-1",
        messageId: "c1",
      },
    };
    const sources = [
      status(),
      status({ id: "chats", kind: "chats", label: "Slack" }),
    ];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [a1, a2]),
        sourceLine(sources[1], [chat]),
        doneLine([a1, a2, chat], sources),
      ]),
    );
    const { container } = renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText(/3 results/)).toBeTruthy();
    });
    expect(screen.getByText("<b>Harbor</b> & more")).toBeTruthy();
    expect(container.querySelector("b")).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      expect.stringContaining("<b>Harbor</b> & more"),
      expect.stringContaining("Second subject"),
      expect.stringContaining("Project room"),
    ]);
    expect(links[0].getAttribute("href")).toBe(
      "/account-work/mail?thread-id=thread-a1&message-id=a1&back=%2Faccount-work%2Fsearch%3Fq%3Dlease",
    );
    expect(links[2].getAttribute("href")).toBe(
      "/account-work/mail/chats?conversationId=conversation-1",
    );
  });

  it("says so far while the sources are still arriving", async () => {
    const encoder = new TextEncoder();
    const item = emailItem("a1", "Harbor lease");
    mocks.fetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify(sourceLine(status(), [item]))}\n`,
              ),
            );
            // The stream stays open: more sources are still to come.
          },
        }),
        { status: 200 },
      ),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("Harbor lease")).toBeTruthy();
    });
    // All three groups are shown with "so far" until the stream is done.
    expect(screen.getAllByText("so far")).toHaveLength(3);
    expect(screen.getByText(/1 result/)).toBeTruthy();
  });

  it("names each failed source once and never names a switched_off source", async () => {
    const sources = [
      status({ id: "mail:slow", label: "Slow mailbox", state: "slow" }),
      status({
        id: "mail:expired",
        label: "Expired mailbox",
        state: "link_expired",
      }),
      status({
        id: "mail:busy",
        label: "Busy mailbox",
        state: "busy",
        retryAfterSeconds: 30,
      }),
      status({ id: "mail:error", label: "Broken mailbox", state: "error" }),
      status({
        id: "mail:off",
        label: "Hidden source",
        state: "switched_off",
      }),
    ];
    mocks.fetch.mockResolvedValue(streamResponse([doneLine([], sources)]));
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText(/Slow mailbox was too slow/)).toBeTruthy();
    });
    expect(screen.getByText(/Expired mailbox: sign-in expired/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect again" })).toBeTruthy();
    expect(screen.getByText(/Busy mailbox is busy/)).toBeTruthy();
    expect(screen.getByText(/Try again in 30 seconds/)).toBeTruthy();
    expect(screen.getByText(/Broken mailbox had an error/)).toBeTruthy();
    expect(screen.queryByText(/Hidden source/)).toBeNull();
    expect(screen.getByText(/No results for/)).toBeTruthy();
    expect(
      screen.getByText("Try fewer words, a name, or another mailbox."),
    ).toBeTruthy();
  });

  it("sends an IMAP mailbox to the consent page to reconnect", async () => {
    mocks.fetch.mockResolvedValue(
      streamResponse([
        doneLine(
          [],
          [
            status({
              id: "mail:imap",
              label: "Imap mailbox",
              emailAccountId: "account-imap",
              provider: "imap",
              state: "link_expired",
            }),
          ],
        ),
      ]),
    );
    renderScreen("?q=lease");
    fireEvent.click(
      await screen.findByRole("button", { name: "Connect again" }),
    );
    expect(mocks.push).toHaveBeenCalledWith(
      "/account-imap/permissions/consent",
    );
    expect(mocks.getAccountLinkingUrl).not.toHaveBeenCalled();
  });

  it("says the answer broke off and searches again on click", async () => {
    mocks.fetch.mockResolvedValue(
      streamResponse([sourceLine(status(), [emailItem("a1", "Harbor lease")])]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("The answer broke off.")).toBeTruthy();
    });
    expect(screen.getByText("Harbor lease")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Search again" }));
    await waitFor(() => {
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
    });
  });

  it("shows the signed-out state on a 401", async () => {
    mocks.fetch.mockResolvedValue(new Response(null, { status: 401 }));
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("Your sign-in expired.")).toBeTruthy();
    });
    expect(screen.getByRole("link", { name: "Sign in again" })).toBeTruthy();
  });

  it("sorts each group newest first once all sources have answered, and says so", async () => {
    const older = emailItem(
      "older",
      "Older subject",
      "2026-12-01T00:00:00.000Z",
    );
    const newer = emailItem(
      "newer",
      "Newer subject",
      "2026-12-20T00:00:00.000Z",
    );
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [older, newer]),
        doneLine([older, newer], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("Newest first")).toBeTruthy();
    });
    const after = screen.getAllByRole("link").map((link) => link.textContent);
    expect(after[0]).toContain("Newer subject");
    expect(after[1]).toContain("Older subject");
  });

  it("shows names for every row and an address only where there is no name", async () => {
    const live = {
      ...emailItem("live", "From the app"),
      people: [
        "Dana Quill <dana@example.com>",
        '"Park, Lee" <lee@example.com>',
      ],
    };
    const indexed = {
      ...emailItem("indexed", "From the index"),
      people: ["Dana Quill", "kim@example.com"],
    };
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [live, indexed]),
        doneLine([live, indexed], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText(/Dana Quill, Park, Lee/)).toBeTruthy();
    });
    expect(screen.getByText(/Dana Quill, kim@example.com/)).toBeTruthy();
    expect(screen.queryByText(/dana@example.com/)).toBeNull();
  });

  it("keeps rows where they arrived, and does not say Newest first, before the answer is whole", async () => {
    const older = emailItem(
      "older",
      "Older subject",
      "2026-12-01T00:00:00.000Z",
    );
    const newer = emailItem(
      "newer",
      "Newer subject",
      "2026-12-20T00:00:00.000Z",
    );
    mocks.fetch.mockResolvedValue(
      streamResponse([sourceLine(status(), [older, newer])]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getAllByRole("link").length).toBe(2);
    });
    const rows = screen.getAllByRole("link").map((link) => link.textContent);
    expect(rows[0]).toContain("Older subject");
    expect(screen.queryByText("Newest first")).toBeNull();
  });

  describe("when the answer is whole under a reader", () => {
    const older = emailItem(
      "older",
      "Older subject",
      "2026-12-01T00:00:00.000Z",
    );
    const newer = emailItem(
      "newer",
      "Newer subject",
      "2026-12-20T00:00:00.000Z",
    );

    async function arriveThenFinish(act: () => void) {
      const sources = [status()];
      const { response, release } = gatedStream(
        [sourceLine(sources[0], [older, newer])],
        [doneLine([older, newer], sources)],
      );
      mocks.fetch.mockResolvedValue(response);
      renderScreen("?q=lease");
      await waitFor(() => expect(screen.getAllByRole("link").length).toBe(2));
      act();
      release();
      await waitFor(() => expect(screen.queryByText("Searching…")).toBeNull());
      // The answer is whole once the heading no longer says "so far".
      await waitFor(() => expect(screen.queryByText("so far")).toBeNull());
      return screen.getAllByRole("link").map((link) => link.textContent);
    }

    it("keeps the rows where they are when the reader has scrolled, and does not say Newest first", async () => {
      Object.defineProperty(window, "scrollY", {
        value: 120,
        configurable: true,
      });
      try {
        const rows = await arriveThenFinish(() => {});
        expect(rows[0]).toContain("Older subject");
        expect(screen.queryByText("Newest first")).toBeNull();
      } finally {
        Object.defineProperty(window, "scrollY", {
          value: 0,
          configurable: true,
        });
      }
    });

    it("a new search begins at the top of the page, and sorts as before", async () => {
      Object.defineProperty(window, "scrollY", {
        value: 120,
        configurable: true,
      });
      const scrollTo = vi.fn(() => {
        Object.defineProperty(window, "scrollY", {
          value: 0,
          configurable: true,
        });
      });
      vi.stubGlobal("scrollTo", scrollTo);
      try {
        const sources = [status()];
        mocks.fetch.mockImplementation(async () =>
          streamResponse([
            sourceLine(sources[0], [older, newer]),
            doneLine([older, newer], sources),
          ]),
        );
        const view = renderScreen("?q=lease");
        await waitFor(() => expect(screen.queryByText("so far")).toBeNull());
        await waitFor(() => expect(screen.getAllByRole("link").length).toBe(2));
        expect(scrollTo).not.toHaveBeenCalled();
        expect(screen.queryByText("Newest first")).toBeNull();
        view.rerender(
          <NuqsTestingAdapter searchParams="?q=rent" hasMemory>
            <SearchScreen emailAccountId="account-work" />
          </NuqsTestingAdapter>,
        );
        await waitFor(() => expect(scrollTo).toHaveBeenCalled());
        await waitFor(() =>
          expect(screen.getByText("Newest first")).toBeTruthy(),
        );
      } finally {
        Object.defineProperty(window, "scrollY", {
          value: 0,
          configurable: true,
        });
      }
    });

    it("keeps the rows where they are when the focus is inside the list", async () => {
      const rows = await arriveThenFinish(() =>
        screen.getAllByRole("link")[1].focus(),
      );
      expect(rows[0]).toContain("Older subject");
      expect(screen.queryByText("Newest first")).toBeNull();
    });

    it("still sorts when the focus is on a filter button, not in the list", async () => {
      const rows = await arriveThenFinish(() =>
        screen.getByRole("button", { name: /^Emails/ }).focus(),
      );
      expect(rows[0]).toContain("Newer subject");
      expect(screen.getByText("Newest first")).toBeTruthy();
    });

    it("keeps the rows where they are while a finger is on the list", async () => {
      const rows = await arriveThenFinish(() =>
        fireEvent.touchStart(screen.getAllByRole("link")[0]),
      );
      expect(rows[0]).toContain("Older subject");
      expect(screen.queryByText("Newest first")).toBeNull();
    });

    it("sorts when nobody is reading the list", async () => {
      const rows = await arriveThenFinish(() => {});
      expect(rows[0]).toContain("Newer subject");
      expect(screen.getByText("Newest first")).toBeTruthy();
    });
  });

  it("shows two different people with the same name, and one person once", async () => {
    const item = {
      ...emailItem("twins", "Two Danas"),
      people: [
        "Dana Quill <dana@one.example>",
        "Dana Quill <dana@two.example>",
        "Dana Quill <DANA@one.example>",
      ],
    };
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [item]),
        doneLine([item], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText(/Dana Quill, Dana Quill/)).toBeTruthy();
    });
    expect(screen.queryByText(/Dana Quill, Dana Quill, Dana Quill/)).toBeNull();
  });

  it("has:file filters the rows that arrived and says so", async () => {
    const email = emailItem("a1", "Harbor lease");
    const file = fileItem("f1");
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [email, file]),
        doneLine([email, file], sources),
      ]),
    );
    renderScreen("?q=lease+has%3Afile");
    await waitFor(() => {
      expect(screen.getByText("Lease.pdf")).toBeTruthy();
    });
    // The email row is gone; the file row keeps its folder snippet.
    expect(screen.queryByText("A line of text")).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(
      screen.getByText("has:file is applied to the results shown."),
    ).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/search?text=lease",
      expect.anything(),
    );
  });

  it("the filter counts stay those of the whole answer whichever filter is pressed", async () => {
    const email = emailItem("a1", "Harbor lease");
    const file = fileItem("f1");
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [email, file]),
        doneLine([email, file], sources),
      ]),
    );
    renderScreen("?q=lease&kind=file");
    await waitFor(() => {
      expect(screen.getByText("Lease.pdf")).toBeTruthy();
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/search?text=lease",
      expect.anything(),
    );
    const count = (name: RegExp) =>
      screen.getByRole("button", { name }).querySelector("span")?.textContent;
    expect(count(/^All\d/)).toBe("2");
    expect(count(/^Emails/)).toBe("1");
    expect(count(/^Files/)).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: /^Emails/ }));
    await waitFor(() => {
      expect(screen.getByText("Harbor lease")).toBeTruthy();
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(count(/^All\d/)).toBe("2");
    expect(count(/^Files/)).toBe("1");
  });

  it("one row per conversation: the newest matching mail, with how many match, opening at that mail", async () => {
    const older = emailItem("a1", "Harbor lease", "2026-12-01T10:00:00.000Z");
    const newer = emailItem(
      "a2",
      "Re: Harbor lease",
      "2026-12-03T10:00:00.000Z",
    );
    older.conversation = "<harbor@example>";
    newer.conversation = "<harbor@example>";
    const third = emailItem(
      "a3",
      "Re: Re: Harbor lease",
      "2026-12-02T10:00:00.000Z",
    );
    third.conversation = "<harbor@example>";
    const other = emailItem("b1", "Dock repairs", "2026-12-02T10:00:00.000Z");
    const sources = [status()];
    const all = [older, newer, third, other];
    mocks.fetch.mockResolvedValue(
      streamResponse([sourceLine(sources[0], all), doneLine(all, sources)]),
    );
    renderScreen("?q=lease&kind=email");
    await waitFor(() => {
      expect(screen.getByText("Re: Harbor lease")).toBeTruthy();
    });
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0].textContent).toContain("Re: Harbor lease");
    expect(links[0].textContent).toContain("3 mails");
    expect(links[1].textContent).not.toContain("mails");
    const href = new URL(links[0].getAttribute("href") ?? "", "http://x");
    expect(href.pathname).toBe("/account-work/mail");
    expect(href.searchParams.get("thread-id")).toBe("thread-a2");
    expect(href.searchParams.get("message-id")).toBe("a2");
    expect(href.searchParams.get("back")).toBe(
      "/account-work/search?q=lease&kind=email",
    );
    expect(screen.getByRole("button", { name: /^Emails/ }).textContent).toBe(
      "Emails4",
    );
  });

  it("counts the rows as shown: a conversation held in two mailboxes is one", async () => {
    const work = emailItem("w1", "Harbor lease", "2026-12-01T10:00:00.000Z");
    const home = emailItem("h1", "Harbor lease", "2026-12-01T10:00:01.000Z");
    work.conversation = "<harbor@example>";
    home.conversation = "<harbor@example>";
    const other = emailItem("b1", "Dock repairs", "2026-12-02T10:00:00.000Z");
    const sources = [status()];
    const all = [work, home, other];
    mocks.fetch.mockResolvedValue(
      streamResponse([sourceLine(sources[0], all), doneLine(all, sources)]),
    );
    renderScreen("?q=lease&kind=email");
    await waitFor(() => {
      expect(screen.getAllByRole("link")).toHaveLength(2);
    });
    expect(screen.getByRole("heading", { name: /^Emails/ }).textContent).toBe(
      "Emails (2)",
    );
    expect(screen.getByText(/2 results/)).toBeTruthy();
  });

  it("a whole conversation lists every one of its mails", async () => {
    const mails = ["a1", "a2", "a3"].map((id, index) => ({
      ...emailItem(id, `Mail ${id}`, `2026-12-0${index + 1}T10:00:00.000Z`),
      conversation: "<harbor@example>",
    }));
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([sourceLine(sources[0], mails), doneLine(mails, sources)]),
    );
    renderScreen("?thread=%3Charbor%40example%3E");
    await waitFor(() => {
      expect(screen.getByText("Mail a1")).toBeTruthy();
    });
    expect(screen.getAllByRole("link")).toHaveLength(3);
  });

  it("a filter with nothing in it says so, and counts only what it shows", async () => {
    const mails = [emailItem("a1", "Harbor lease"), emailItem("a2", "Dock")];
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([sourceLine(sources[0], mails), doneLine(mails, sources)]),
    );
    renderScreen("?q=lease&kind=file");
    await waitFor(() => {
      expect(screen.getByText("No results for “lease”.")).toBeTruthy();
    });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toContain(
      "0 results",
    );
    expect(screen.queryByText("Newest first")).toBeNull();
  });

  it("shows the empty prompt without a request when q is empty", () => {
    renderScreen("");
    expect(screen.getByText("Search everything")).toBeTruthy();
    expect(
      screen.getByText(
        "Search your mail, messages and files. Try words like from:dana or in:work, and add has:file to a word to see only files.",
      ),
    ).toBeTruthy();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  function eventItem(
    id: string,
    overrides: {
      title?: string;
      url?: string | null;
      event?: Partial<NonNullable<SearchItem["event"]>>;
    } = {},
  ): SearchItem {
    const event = {
      start: "2026-03-10T10:00:00.000Z",
      end: "2026-03-10T11:00:00.000Z",
      allDay: false,
      place: "Harbor room",
      ...overrides.event,
    };
    return {
      kind: "event",
      id,
      account: "work@example.com",
      accounts: ["work@example.com"],
      title: overrides.title ?? "Harbor lease review",
      people: ["Dana"],
      date: event.start,
      snippet: "",
      threadId: null,
      open: {
        kind: "event",
        emailAccountId: "account-work",
        url:
          overrides.url === undefined
            ? "https://calendar.google.com/calendar/event?eid=made-up"
            : overrides.url,
      },
      event,
    };
  }

  function indexStatus(
    indexGroups: NonNullable<SearchSourceStatus["indexGroups"]> = [],
  ): SearchSourceStatus {
    return status({ id: "index", kind: "index", label: "Index", indexGroups });
  }

  it("an Events group after Files, with its count and its chip", async () => {
    const file = fileItem("f1");
    const event = eventItem("ev1");
    const sources = [
      status(),
      indexStatus([
        { kind: "file", shown: 1, total: 1, more: false },
        { kind: "event", shown: 1, total: 1, more: false },
      ]),
    ];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [file]),
        sourceLine(sources[1], [event]),
        doneLine([file, event], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("Harbor lease review")).toBeTruthy();
    });
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent),
    ).toEqual(["Files (1)", "Events (1)"]);
    expect(screen.getByRole("button", { name: /Events/ }).textContent).toBe(
      "Events1",
    );
    const row = screen.getByRole("link", { name: /Harbor lease review/ });
    expect(row.getAttribute("href")).toBe(
      "https://calendar.google.com/calendar/event?eid=made-up&action=VIEW",
    );
    expect(row.getAttribute("target")).toBe("_blank");
    expect(row.getAttribute("rel")).toBe("noopener noreferrer");
    expect(row.textContent).toContain("Dana");
    expect(row.textContent).toContain("Harbor room");
    expect(row.textContent).toContain("work@example.com");
  });

  it("the Events chip filters the answer without asking again", async () => {
    const event = eventItem("ev1");
    const sources = [
      indexStatus([{ kind: "event", shown: 1, total: 1, more: false }]),
    ];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [event]),
        doneLine([event], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Events/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Events/ }));
    await waitFor(() => {
      expect(screen.getByText("Harbor lease review")).toBeTruthy();
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/search?text=lease",
      expect.anything(),
    );
  });

  it("index on without an event source: no Events chip", async () => {
    const email = emailItem("a1", "Harbor lease");
    const sources = [
      status(),
      indexStatus([{ kind: "email", shown: 1, total: 1, more: false }]),
    ];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [email]),
        doneLine([email], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("Harbor lease")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Events/ })).toBeNull();
  });

  it("index off: no Events chip and no Events group", async () => {
    const email = emailItem("a1", "Harbor lease");
    const file = fileItem("f1");
    const sources = [status()];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [email, file]),
        doneLine([email, file], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("Lease.pdf")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Events/ })).toBeNull();
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent),
    ).toEqual(["Emails (1)", "Files (1)"]);
  });

  it.each([
    "switched_off",
    "failed",
    "timed_out",
  ] as const)("index %s: no Events chip and no Events group", async (state) => {
    const email = emailItem("a1", "Harbor lease");
    const file = fileItem("f1");
    const sources = [
      status(),
      { ...indexStatus(), state, count: 0 } as SearchSourceStatus,
    ];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [email, file]),
        doneLine([email, file], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("Lease.pdf")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Events/ })).toBeNull();
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent),
    ).toEqual(["Emails (1)", "Files (1)"]);
  });

  it("an event without a safe link is a row, not a link", async () => {
    const linked = eventItem("ev1");
    const unlinked = eventItem("ev2", {
      title: "No link meeting",
      url: "https://evil.example/event",
    });
    const sources = [
      indexStatus([{ kind: "event", shown: 1, total: 1, more: false }]),
    ];
    mocks.fetch.mockResolvedValue(
      streamResponse([
        sourceLine(sources[0], [linked, unlinked]),
        doneLine([linked, unlinked], sources),
      ]),
    );
    renderScreen("?q=lease");
    await waitFor(() => {
      expect(screen.getByText("No link meeting")).toBeTruthy();
    });
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("an all-day event shows the same day in three zones, a timed one its own hour", async () => {
    const allDay = eventItem("ev-day", {
      title: "All-day standup",
      event: {
        start: "2026-03-10T00:00:00.000Z",
        end: "2026-03-11T00:00:00.000Z",
        allDay: true,
      },
    });
    const timed = eventItem("ev-time", { title: "Timed review" });
    const sources = [
      indexStatus([{ kind: "event", shown: 1, total: 1, more: false }]),
    ];
    // A fresh body per render: a Response can only be read once.
    mocks.fetch.mockImplementation(() =>
      Promise.resolve(
        streamResponse([
          sourceLine(sources[0], [allDay, timed]),
          doneLine([allDay, timed], sources),
        ]),
      ),
    );

    const dayTexts: string[] = [];
    const timeTexts: string[] = [];
    try {
      for (const zone of ["UTC", "America/Los_Angeles", "Asia/Tokyo"]) {
        vi.stubEnv("TZ", zone);
        const { unmount } = renderScreen("?q=lease");
        await waitFor(() => {
          expect(screen.getByText("All-day standup")).toBeTruthy();
        });
        dayTexts.push(
          screen.getByRole("link", { name: /All-day standup/ }).textContent ??
            "",
        );
        timeTexts.push(
          screen.getByRole("link", { name: /Timed review/ }).textContent ?? "",
        );
        unmount();
      }
    } finally {
      vi.unstubAllEnvs();
    }

    // The same day in every zone, and no hour on an all-day row.
    expect(new Set(dayTexts).size).toBe(1);
    expect(dayTexts[0]).toContain("Mar 10");
    expect(dayTexts[0]).toContain("2026");
    expect(dayTexts[0]).not.toMatch(/\d{1,2}:\d{2}/);
    // The timed row really does follow the browser's zone.
    expect(new Set(timeTexts).size).toBe(3);
    expect(timeTexts[0]).toContain("10:00 AM");
    expect(timeTexts[1]).toContain("3:00 AM");
    expect(timeTexts[2]).toContain("7:00 PM");
  });
});
