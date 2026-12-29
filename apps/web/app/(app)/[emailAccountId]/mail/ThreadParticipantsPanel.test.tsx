// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadMessage } from "@/components/email-list/types";
import { ThreadParticipantsPanel } from "./ThreadParticipantsPanel";

const openComposeTo = vi.hoisted(() => vi.fn());

vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_SUPPORT_EMAIL: "support@example.com" },
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "acc-1",
    userEmail: "owner@example.com",
  }),
}));
vi.mock("@/providers/ComposeModalProvider", () => ({
  useComposeModal: () => ({ openComposeTo }),
}));

const messages = [
  message("m1", {
    from: "Ada <ada@example.com>",
    to: "Bo <bo@example.com>, owner@example.com",
    cc: "Cy <cy@example.com>, undisclosed-recipients:;, Bad <bad@>",
    attachments: [
      {
        attachmentId: "a1",
        filename: "plan.pdf",
        mimeType: "application/pdf",
        size: 10,
      },
    ],
  }),
  message("d1", {
    from: "Draft <draft@example.com>",
    to: "x@example.com",
    labelIds: ["DRAFT"],
    attachments: [
      {
        attachmentId: "a2",
        filename: "draft-only.pdf",
        mimeType: "application/pdf",
        size: 10,
      },
    ],
  }),
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  openComposeTo.mockClear();
  fetchMock = vi.fn().mockRejectedValue(new Error("engine off"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ThreadParticipantsPanel without the engine", () => {
  const cases: [string, () => Promise<Response>][] = [
    ["a rejected lookup", () => Promise.reject(new Error("off"))],
    [
      "an unreachable answer",
      () => Promise.resolve(json({ status: "unreachable" })),
    ],
    [
      "an empty answer",
      () =>
        Promise.resolve(
          json({ status: "ok", data: { rows: [], nextCursor: null } }),
        ),
    ],
  ];

  it.each(cases)("still shows everyone with %s", async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    renderPanel();
    for (const text of [
      "Ada",
      "ada@example.com",
      "Bo",
      "Cy",
      "me",
      "undisclosed-recipients:;",
    ]) {
      expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    }
    expect(screen.queryByText("Draft")).toBeNull();
    expect(screen.getAllByText("Wrote").length).toBe(1);
    expect(screen.getAllByText("Cc only").length).toBe(3);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const hrefs = links();
    expect(hrefs).toContain("/acc-1/mail?q=ada%40example.com");
    expect(hrefs.some((href) => href.includes("/contacts/"))).toBe(false);
  });

  it("starts no lookup and gives no link for an incomplete address", async () => {
    renderPanel();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes("bad"))).toBe(false);
    expect(urls.some((url) => url.includes("undisclosed"))).toBe(false);
    expect(links().some((href) => href.includes("bad"))).toBe(false);
  });

  it("cannot select the owner or a row without an address", () => {
    renderPanel();
    for (const name of [/Select me/, /Select undisclosed/]) {
      expect(
        (screen.getByRole("checkbox", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
  });
});

describe("ThreadParticipantsPanel", () => {
  it("links a resolved person to their page and open items", async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        json(
          url.includes("ada")
            ? { status: "ok", data: { rows: [{ id: "p1" }], nextCursor: null } }
            : { status: "unavailable" },
        ),
      ),
    );
    renderPanel();
    await screen.findByRole("link", { name: "Open items" });
    const ada = screen.getAllByText("ada@example.com")[0].closest("li");
    const hrefs = Array.from(ada?.querySelectorAll("a") ?? []).map((a) =>
      a.getAttribute("href"),
    );
    expect(hrefs).toEqual([
      "/acc-1/mail?q=ada%40example.com",
      "/acc-1/contacts/p1",
      "/acc-1/contacts/p1?tab=open",
    ]);
  });

  it("looks addresses up one after another", async () => {
    let running = 0;
    let most = 0;
    fetchMock.mockImplementation(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      return json({ status: "unavailable" });
    });
    renderPanel();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(most).toBe(1);
  });

  it("lists files of non-draft messages and requests none until a download", () => {
    renderPanel();
    expect(screen.getByTitle("plan.pdf")).toBeTruthy();
    expect(screen.queryByTitle("draft-only.pdf")).toBeNull();
    expect(
      fetchMock.mock.calls.every(([url]) =>
        String(url).startsWith("/api/user/people"),
      ),
    ).toBe(true);
  });

  it("shows the older-messages note only while more are unloaded", () => {
    const view = renderPanel({ hasMore: true });
    expect(screen.queryByText(/Older messages are not loaded/)).toBeTruthy();
    view.unmount();
    renderPanel({ hasMore: false });
    expect(screen.queryByText(/Older messages are not loaded/)).toBeNull();
  });

  it("shows the incomplete-files note only for a listed message without its body", () => {
    const view = renderPanel({ missingBodyIds: new Set(["m1"]) });
    expect(screen.queryByText(/may be incomplete/)).toBeTruthy();
    view.unmount();
    renderPanel({ missingBodyIds: new Set(["d1", "elsewhere"]) });
    expect(screen.queryByText(/may be incomplete/)).toBeNull();
  });

  it("filters the contact list without another fetch", async () => {
    renderPanel();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    fireEvent.change(screen.getByLabelText("Search people on this thread"), {
      target: { value: "cy@" },
    });
    expect(screen.queryByRole("checkbox", { name: /Select Ada/ })).toBeNull();
    expect(screen.getByRole("checkbox", { name: /Select Cy/ })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("writes to the selected people after closing, from the thread's account", () => {
    const calls: string[] = [];
    const onClose = vi.fn(() => calls.push("close"));
    openComposeTo.mockImplementation(() => calls.push("compose"));
    renderPanel({ onClose });
    fireEvent.click(screen.getByRole("checkbox", { name: /Select Ada/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Select Cy/ }));
    fireEvent.click(screen.getByRole("button", { name: "Write to them" }));
    expect(calls).toEqual(["close", "compose"]);
    expect(openComposeTo).toHaveBeenCalledWith(
      ["ada@example.com", "cy@example.com"],
      "acc-1",
    );
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("send")),
    ).toBe(false);
  });
});

function renderPanel(
  props: Partial<React.ComponentProps<typeof ThreadParticipantsPanel>> = {},
) {
  return render(
    <ThreadParticipantsPanel
      hasMore={false}
      messages={messages}
      onClose={vi.fn()}
      variant="inline"
      {...props}
    />,
  );
}

function links() {
  return screen
    .getAllByRole("link")
    .map((link) => link.getAttribute("href") ?? "");
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200 });
}

function message(id: string, fields: Record<string, unknown>) {
  const { from, to, cc, ...rest } = fields;
  return {
    id,
    threadId: "t1",
    headers: { from, to, cc, subject: "Plan", date: "" },
    ...rest,
  } as unknown as ThreadMessage;
}
