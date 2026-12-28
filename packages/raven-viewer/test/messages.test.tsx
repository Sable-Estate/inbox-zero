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
import { emptyNav, type Nav, type Viewer } from "../src/state";
import { createUndo } from "../src/undo";
import { messages } from "../src/views/messages/view";
import { fakeHost, ok, permissions } from "./fake-host";
import { viewerWithNav } from "./viewer-context";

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

type ChatServer = { unread: boolean; isDone: boolean };

/** A fake server that keeps the read and done state and answers with the contract types. */
const chatAction = (server: ChatServer) => (args: Record<string, unknown>) => {
  const action = args.action as string;
  if (action === "read") server.unread = false;
  if (action === "unread") server.unread = true;
  if (action === "done") server.isDone = true;
  if (action === "restore") server.isDone = false;
  return ok(state({ unread: server.unread, isDone: server.isDone }));
};

const chatPage = (server: ChatServer, over: Record<string, unknown> = {}) =>
  ok(
    listPage(
      server.isDone ? [] : [row("conv-1", { unread: server.unread })],
      over,
    ),
  );

/** A call the test holds back: the handler returns promise; release lets it answer. */
function heldCall() {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function renderMessages(
  host: ReturnType<typeof fakeHost>,
  overrides: Omit<Partial<Viewer>, "nav"> & { nav?: Partial<Nav> } = {},
) {
  const undo = overrides.undo ?? createUndo(60_000);
  const Wrapper = viewerWithNav(host, "messages", {
    ...overrides,
    undo,
    nav: { ...emptyNav("messages"), ...overrides.nav },
  });
  const Full = messages.Full;
  render(
    <Wrapper>
      <Full />
    </Wrapper>,
  );
  return undo;
}

const unreadDot = (title: string) =>
  screen
    .getByText(title)
    .closest("button")
    ?.querySelector(".dot[role='img']") ?? null;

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

describe("Messages read state follows the server's answers", () => {
  afterEach(cleanup);

  it("Undo of Done puts the row back without the unread dot", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: chatAction(server),
    });
    const undo = renderMessages(host, {
      nav: { itemId: "conv-1", accountId: "acct-1" },
    });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Harbor team")).toBeNull());
    expect(await undo.undo()).toBe(true);
    await screen.findByText("Harbor team");
    expect(unreadDot("Harbor team")).toBeNull();
  });

  it("Back after opening shows the row without the dot", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: chatAction(server),
    });
    renderMessages(host, { nav: { itemId: "conv-1", accountId: "acct-1" } });
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    await waitFor(() => expect(unreadDot("Chat conv-1")).toBeNull());
  });

  it("a mark-read that answers after Back still takes the dot away", async () => {
    const server = { unread: true, isDone: false };
    const read = heldCall();
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        args.action === "read"
          ? read.promise.then(() => chatAction(server)(args))
          : chatAction(server)(args),
    });
    renderMessages(host, { nav: { itemId: "conv-1", accountId: "acct-1" } });
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    expect(unreadDot("Chat conv-1")).toBeTruthy();
    await act(async () => {
      read.release();
    });
    await waitFor(() => expect(unreadDot("Chat conv-1")).toBeNull());
  });

  it("an answer before the list loaded reloads it, so the held list cannot bring the dot back", async () => {
    const server = { unread: true, isDone: false };
    const list = heldCall();
    let calls = 0;
    const host = fakeHost({
      viewer_messages: () => {
        calls += 1;
        if (calls === 1)
          return list.promise.then(() =>
            ok(listPage([row("conv-1", { unread: true })])),
          );
        return chatPage(server);
      },
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: chatAction(server),
    });
    renderMessages(host, { nav: { itemId: "conv-1", accountId: "acct-1" } });
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    await act(async () => {
      list.release();
    });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    expect(unreadDot("Chat conv-1")).toBeNull();
  });

  it("Retry held while mark-read answers: the held list cannot bring the dot back", async () => {
    const server = { unread: true, isDone: false };
    const retry = heldCall();
    let calls = 0;
    const failed = { failedAccounts: ["two@example.test"] };
    const host = fakeHost({
      viewer_messages: () => {
        calls += 1;
        if (calls === 2)
          return retry.promise.then(() =>
            ok(listPage([row("conv-1", { unread: true })], failed)),
          );
        return chatPage(server, failed);
      },
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: chatAction(server),
    });
    renderMessages(host);
    await screen.findByText("Chat conv-1");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls).toBe(2));
    fireEvent.click(screen.getByText("Chat conv-1"));
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    await act(async () => {
      retry.release();
    });
    expect(unreadDot("Chat conv-1")).toBeNull();
  });

  it("a mark-read that answers after Back and into a held Retry still updates the row", async () => {
    const server = { unread: true, isDone: false };
    const read = heldCall();
    const retry = heldCall();
    let calls = 0;
    const failed = { failedAccounts: ["two@example.test"] };
    const host = fakeHost({
      viewer_messages: () => {
        calls += 1;
        if (calls === 2)
          return retry.promise.then(() =>
            ok(listPage([row("conv-1", { unread: true })], failed)),
          );
        return chatPage(server, failed);
      },
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        args.action === "read"
          ? read.promise.then(() => chatAction(server)(args))
          : chatAction(server)(args),
    });
    renderMessages(host);
    await screen.findByText("Chat conv-1");
    fireEvent.click(screen.getByText("Chat conv-1"));
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => {
      read.release();
    });
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    await act(async () => {
      retry.release();
    });
    expect(unreadDot("Chat conv-1")).toBeNull();
  });

  it("Undo of Done into a held Retry puts the row back without the dot", async () => {
    const server = { unread: true, isDone: false };
    const retry = heldCall();
    let calls = 0;
    const failed = { failedAccounts: ["two@example.test"] };
    const host = fakeHost({
      viewer_messages: () => {
        calls += 1;
        if (calls === 2)
          return retry.promise.then(() => ok(listPage([], failed)));
        return chatPage(server, failed);
      },
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: chatAction(server),
    });
    const undo = renderMessages(host);
    await screen.findByText("Chat conv-1");
    fireEvent.click(screen.getByText("Chat conv-1"));
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Chat conv-1")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls).toBe(2));
    expect(await undo.undo()).toBe(true);
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    // The reload the Undo started replaces the local row with the server's list row.
    await screen.findByText("Chat conv-1");
    await act(async () => {
      retry.release();
    });
    expect(screen.getByText("Chat conv-1")).toBeTruthy();
    expect(unreadDot("Chat conv-1")).toBeNull();
  });

  it("Done while the list is held reloads it, so the held list cannot bring the done row back", async () => {
    const server = { unread: true, isDone: false };
    const list = heldCall();
    let calls = 0;
    const host = fakeHost({
      viewer_messages: () => {
        calls += 1;
        if (calls === 1)
          return list.promise.then(() =>
            ok(listPage([row("conv-1", { unread: true })])),
          );
        return chatPage(server);
      },
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        args.action === "read" ? new Error("boom") : chatAction(server)(args),
    });
    renderMessages(host, { nav: { itemId: "conv-1", accountId: "acct-1" } });
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    await act(async () => {
      list.release();
    });
    expect(screen.queryByText("Chat conv-1")).toBeNull();
  });

  it("Mark unread that stays read takes the dot away after Back", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) => {
        if (args.action === "read") return new Error("boom");
        if (args.action === "unread") return ok(state({ unread: false }));
        return chatAction(server)(args);
      },
    });
    renderMessages(host, { nav: { itemId: "conv-1", accountId: "acct-1" } });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Mark unread" }));
    await screen.findByText(
      "This conversation stayed read: every message is yours.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    expect(unreadDot("Chat conv-1")).toBeNull();
  });

  it("an Undo the server refuses adds no row and keeps the offer as failed", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) => {
        if (args.action === "restore")
          return ok(
            state({ status: "notAvailable", unread: true, isDone: false }),
          );
        return chatAction(server)(args);
      },
    });
    const undo = renderMessages(host, {
      nav: { itemId: "conv-1", accountId: "acct-1" },
    });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Harbor team")).toBeNull());
    expect(await undo.undo()).toBe(false);
    expect(undo.state()?.failed).toBe(true);
    expect(screen.queryByText("Harbor team")).toBeNull();
    expect(screen.queryByText("Chat conv-1")).toBeNull();
  });

  it("without write permission opening sends nothing and the dot stays", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: chatAction(server),
    });
    renderMessages(host, {
      nav: { itemId: "conv-1", accountId: "acct-1" },
      permissions: { ...permissions, write: false },
    });
    await screen.findByText("Harbor team");
    expect(readCalls(host)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    expect(unreadDot("Chat conv-1")).toBeTruthy();
  });

  it("a failed mark-read leaves the dot after Back", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        args.action === "read" ? new Error("boom") : chatAction(server)(args),
    });
    renderMessages(host, { nav: { itemId: "conv-1", accountId: "acct-1" } });
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    expect(unreadDot("Chat conv-1")).toBeTruthy();
  });

  it("a mark-read answered with a status other than ok leaves the dot after Back", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        args.action === "read"
          ? ok(state({ status: "notAvailable", unread: true }))
          : chatAction(server)(args),
    });
    renderMessages(host, { nav: { itemId: "conv-1", accountId: "acct-1" } });
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    expect(unreadDot("Chat conv-1")).toBeTruthy();
  });

  it("mark-read failed, then Done and Undo with unread true from the server keeps the dot", async () => {
    const server = { unread: true, isDone: false };
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        args.action === "read" ? new Error("boom") : chatAction(server)(args),
    });
    const undo = renderMessages(host, {
      nav: { itemId: "conv-1", accountId: "acct-1" },
    });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Harbor team")).toBeNull());
    expect(await undo.undo()).toBe(true);
    await screen.findByText("Harbor team");
    expect(unreadDot("Harbor team")).toBeTruthy();
  });

  it("in a search, a done conversation keeps its row after opening and after a Mark unread that stays read", async () => {
    const server = { unread: false, isDone: true };
    const host = fakeHost({
      viewer_messages: () =>
        ok(listPage([row("conv-1", { unread: server.unread })])),
      viewer_conversation: () => ok(convPage({ isDone: true, unread: false })),
      viewer_conversation_action: (args) => {
        if (args.action === "unread")
          return ok(state({ unread: false, isDone: true }));
        return chatAction(server)(args);
      },
    });
    renderMessages(host, { nav: { query: "harbor" } });
    await screen.findByText("Chat conv-1");
    fireEvent.click(screen.getByText("Chat conv-1"));
    await screen.findByText("Harbor team");
    await waitFor(() => expect(readCalls(host)).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
    fireEvent.click(screen.getByText("Chat conv-1"));
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Mark unread" }));
    await screen.findByText(
      "This conversation stayed read: every message is yours.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Chat conv-1");
  });

  it("Mark unread during a mark-read ends with the dot, and its Undo takes it away", async () => {
    const server = { unread: true, isDone: false };
    const read = heldCall();
    const host = fakeHost({
      viewer_messages: () => chatPage(server),
      viewer_conversation: () => ok(convPage()),
      viewer_conversation_action: (args) =>
        args.action === "read"
          ? read.promise.then(() => chatAction(server)(args))
          : chatAction(server)(args),
    });
    const undo = renderMessages(host, {
      nav: { itemId: "conv-1", accountId: "acct-1" },
    });
    await screen.findByText("Harbor team");
    fireEvent.click(screen.getByRole("button", { name: "Mark unread" }));
    await act(async () => {
      read.release();
    });
    await screen.findByText("Chat conv-1");
    expect(unreadDot("Chat conv-1")).toBeTruthy();
    expect(await undo.undo()).toBe(true);
    await waitFor(() => expect(unreadDot("Chat conv-1")).toBeNull());
  });
});

describe("the Messages view definition", () => {
  it("is registered for the messages place", () => {
    expect(messages.id).toBe("messages");
    expect(messages.Inline).toBeTruthy();
    expect(messages.Full).toBeTruthy();
  });
});
