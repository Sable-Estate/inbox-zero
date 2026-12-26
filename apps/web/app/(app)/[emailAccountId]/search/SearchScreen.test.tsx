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
        "/api/search?text=lease&person=dana&sources=mail&emailAccountId=account-work",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText("Harbor lease")).toBeTruthy();
    });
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
      "/account-work/mail?thread-id=thread-a1",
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

  it("shows the empty prompt without a request when q is empty", () => {
    renderScreen("");
    expect(screen.getByText("Search everything")).toBeTruthy();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
