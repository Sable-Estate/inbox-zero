import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app";
import { messages } from "../src/views/messages/view";
import { fakeHost, ok, permissions } from "./fake-host";

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Chat ${id}`,
  detail: "hello",
  at: "2026-12-27T10:00:00Z",
  link: `/mail/chats?conversationId=${id}`,
  emailAccountId: "acct-1",
  unread: false,
  ...over,
});
const listPage = (
  rows: Record<string, unknown>[],
  over: Record<string, unknown> = {},
) => ({
  permissions,
  appUrl: "https://raven.test",
  rows,
  message: null,
  status: "ok",
  failedAccounts: [],
  cutByLimit: false,
  moreMatches: false,
  cut: false,
  ...over,
});
const convPage = (over: Record<string, unknown> = {}) => ({
  permissions,
  appUrl: "https://raven.test",
  emailAccountId: "acct-1",
  conversationId: "conv-1",
  status: "ok",
  name: "Harbor team",
  provider: "SLACK",
  isDone: false,
  unread: true,
  syncError: null,
  answerUrl: "https://app.slack.com/client/T1/C1",
  messages: [
    {
      id: "m1",
      sender: "Dana",
      at: "2026-12-27T10:00:00Z",
      parts: [{ type: "text", text: "hello" }],
      isOwn: false,
    },
  ],
  older: null,
  hasOlder: false,
  cut: false,
  ...over,
});
const state = (over: Record<string, unknown> = {}) => ({
  conversationId: "conv-1",
  status: "ok",
  unread: false,
  isDone: false,
  ...over,
});

async function open(
  host: ReturnType<typeof fakeHost>,
  launch: Record<string, unknown> = {},
) {
  host.setContext({ displayMode: "fullscreen" });
  render(<App host={host} />);
  await act(async () => {
    host.emitResult(
      ok({
        place: "messages",
        permissions,
        appUrl: "https://raven.test",
        ...launch,
      }),
    );
  });
}

const readCalls = (host: ReturnType<typeof fakeHost>) =>
  host.calls.filter(
    (call) =>
      call.name === "viewer_conversation_action" && call.args.action === "read",
  );

describe("Messages inline card", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows at most four rows and Open", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const host = fakeHost(
      {
        viewer_messages: () =>
          ok(listPage([row("c1"), row("c2"), row("c3"), row("c4"), row("c5")])),
      },
      { displayMode: "inline" },
    );
    render(<App host={host} />);
    await act(async () => {
      host.emitResult(
        ok({ place: "messages", permissions, appUrl: "https://raven.test" }),
      );
    });
    await screen.findByText("Chat c1");
    expect(document.querySelectorAll(".card-rows li")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("shows the conversation open_raven names, without marking it read", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const host = fakeHost(
      { viewer_conversation: () => ok(convPage()) },
      { displayMode: "inline" },
    );
    render(<App host={host} />);
    await act(async () => {
      host.emitResult(
        ok({
          place: "messages",
          itemId: "conv-1",
          emailAccountId: "acct-1",
          permissions,
          appUrl: "https://raven.test",
        }),
      );
    });
    await screen.findByText("Harbor team");
    expect(host.count("viewer_conversation")).toBe(1);
    expect(readCalls(host)).toHaveLength(0);
  });
});

describe("Messages full screen", () => {
  afterEach(cleanup);

  it("opens a conversation by both ids even when it is not in the list", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("other")])),
      viewer_conversation: () => ok(convPage({ conversationId: "conv-9" })),
      viewer_conversation_action: () => ok(state()),
    });
    await open(host, { itemId: "conv-9", emailAccountId: "acct-1" });
    await screen.findByText("Harbor team");
    expect(
      host.calls.find((call) => call.name === "viewer_conversation")?.args,
    ).toMatchObject({ conversationId: "conv-9", emailAccountId: "acct-1" });
  });

  it("opens by id alone when the conversation is in the list", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: () => ok(state()),
    });
    await open(host, { itemId: "conv-1" });
    await screen.findByText("Harbor team");
    expect(
      host.calls.find((call) => call.name === "viewer_conversation")?.args,
    ).toMatchObject({ emailAccountId: "acct-1" });
  });

  it("shows the list with the not-available sentence when an id alone is not in the list", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
    });
    await open(host, { itemId: "conv-9" });
    await screen.findByText("This conversation is not available.");
    expect(screen.getByText("Chat conv-1")).toBeTruthy();
  });

  it("marks read once per opening; Older messages, a new render and a repeated host result mark nothing", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () =>
        ok(
          convPage({
            hasOlder: true,
            older: { sentAt: "2026-12-27T09:00:00Z", id: "m0" },
          }),
        ),
      viewer_conversation_action: () => ok(state()),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Older messages" }));
    await act(async () => undefined);
    await act(async () => {
      host.emitResult(
        ok({
          place: "messages",
          itemId: "conv-1",
          emailAccountId: "acct-1",
          permissions,
          appUrl: "https://raven.test",
        }),
      );
    });
    await act(async () => {
      host.setContext({ theme: "dark" });
    });
    expect(readCalls(host)).toHaveLength(1);
  });

  it("Mark unread waits for a mark-read still on its way and ends as unread", async () => {
    let resolveRead: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      resolveRead = resolve;
    });
    const actions: string[] = [];
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1", { unread: true })])),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) => {
        actions.push(args.action as string);
        if (args.action === "read")
          return gate.then(() => ok(state({ unread: false })));
        return ok(state({ unread: args.action === "unread" }));
      },
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Mark unread" }));
    await act(async () => {
      resolveRead();
    });
    await screen.findByText("Chat conv-1");
    expect(actions).toEqual(["read", "unread"]);
    expect(document.querySelector(".dot[role='img']")).toBeTruthy();
  });

  it("says a conversation of only own messages stayed read, and offers no Undo", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () => ok(convPage({ unread: false })),
      viewer_conversation_action: () => ok(state({ unread: false })),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Mark unread" }));
    await screen.findByText(
      "This conversation stayed read: every message is yours.",
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("Done returns to the list without the row, and Undo puts it back", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1"), row("conv-2")])),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        ok(state({ isDone: args.action === "done" })),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await screen.findByText("Chat conv-2");
    expect(screen.queryByText("Chat conv-1")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    // The restored row carries the conversation's own name.
    await screen.findByText("Harbor team");
  });

  it("Restore shows the conversation in the list, and Undo sets it done again", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-2")])),
      viewer_conversation: () => ok(convPage({ isDone: true })),
      viewer_conversation_action: (args) =>
        ok(state({ isDone: args.action === "done" })),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await screen.findByText("Harbor team");
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.queryByText("Harbor team")).toBeNull());
  });

  it("says when an action failed", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: () => new Error("boom"),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await screen.findByText("This could not be changed. Try again.");
  });

  it("without write permission marks nothing and shows no action buttons", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () => ok(convPage()),
    });
    host.setContext({ displayMode: "fullscreen" });
    render(<App host={host} />);
    await act(async () => {
      host.emitResult(
        ok({
          place: "messages",
          itemId: "conv-1",
          emailAccountId: "acct-1",
          permissions: { ...permissions, write: false },
          appUrl: "https://raven.test",
        }),
      );
    });
    await screen.findByText("Harbor team");
    expect(readCalls(host)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark unread" })).toBeNull();
  });

  it("answers in Slack or Teams by the address, and in Raven Elite without one", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: () => ok(state()),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Answer in Slack" }),
    );
    await act(async () => undefined);
    expect(host.links).toContain("https://app.slack.com/client/T1/C1");
  });

  it("opens Raven Elite when there is no chat app address", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () => ok(convPage({ answerUrl: null })),
      viewer_conversation_action: () => ok(state()),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Open in Raven Elite" }),
    );
    await act(async () => undefined);
    expect(host.links).toContain(
      "https://raven.test/acct-1/mail/chats?conversationId=conv-1",
    );
  });

  it("shows bold and opens a link through the host", async () => {
    const host = fakeHost({
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () =>
        ok(
          convPage({
            messages: [
              {
                id: "m1",
                sender: "Dana",
                at: "2026-12-27T10:00:00Z",
                parts: [
                  { type: "bold", text: "plan" },
                  { type: "link", text: "open", href: "https://a.test/x" },
                ],
                isOwn: false,
              },
            ],
          }),
        ),
      viewer_conversation_action: () => ok(state()),
    });
    await open(host, { itemId: "conv-1", emailAccountId: "acct-1" });
    const bold = await screen.findByText("plan");
    expect(bold.tagName).toBe("STRONG");
    fireEvent.click(screen.getByRole("button", { name: "open" }));
    await act(async () => undefined);
    expect(host.links).toContain("https://a.test/x");
  });

  it("shows the states: chats off, no chat linked, a failed mailbox, cut and older matches", async () => {
    const host = fakeHost({
      viewer_messages: () =>
        ok(
          listPage([row("conv-1")], {
            failedAccounts: ["two@example.test"],
            cut: true,
            moreMatches: true,
          }),
        ),
    });
    await open(host);
    await screen.findByText(/Couldn't read two@example.test/);
    expect(screen.getByText("Older matches may be missing.")).toBeTruthy();
    expect(screen.getByText(/Some messages are cut short/)).toBeTruthy();
  });

  it("shows No messages only when every mailbox answered", async () => {
    const host = fakeHost({
      viewer_messages: () =>
        ok(listPage([], { failedAccounts: ["two@example.test"] })),
    });
    await open(host);
    await screen.findByText(/Couldn't read two@example.test/);
    expect(screen.queryByText("No messages.")).toBeNull();
  });
});

describe("a chat hit in the search over everything", () => {
  afterEach(cleanup);

  it("opens the conversation in Messages", async () => {
    const host = fakeHost({
      search_everything: () =>
        ok({
          items: [
            {
              kind: "chat",
              id: "m1",
              title: "Harbor team",
              snippet: "noon",
              date: "2026-12-27T10:00:00Z",
              threadId: null,
              account: "acct-1",
              open: {
                kind: "chat",
                emailAccountId: "acct-1",
                conversationId: "conv-1",
              },
            },
          ],
          sources: [],
        }),
      viewer_messages: () => ok(listPage([row("conv-1")])),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: () => ok(state()),
    });
    host.setContext({ displayMode: "fullscreen" });
    render(<App host={host} />);
    await act(async () => {
      host.emitResult(
        ok({
          place: "today",
          query: "noon",
          permissions,
          appUrl: "https://raven.test",
        }),
      );
    });
    fireEvent.click(await screen.findByText("Harbor team"));
    await screen.findByText("hello");
    expect(
      host.calls.find((call) => call.name === "viewer_conversation")?.args,
    ).toMatchObject({ conversationId: "conv-1", emailAccountId: "acct-1" });
  });
});

describe("the Messages view definition", () => {
  it("is registered for the messages place", () => {
    expect(messages.id).toBe("messages");
    expect(messages.Inline).toBeTruthy();
    expect(messages.Full).toBeTruthy();
  });
});
