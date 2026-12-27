import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createUndo } from "../src/undo";
import { emails } from "../src/views/emails/view";
import { fakeHost, ok, permissions } from "./fake-host";
import { viewerWithNav } from "./viewer-context";

const account = {
  id: "acct-1",
  email: "me@example.test",
  name: null,
  provider: "google",
};
const thread = (id: string, date: string) => ({
  id,
  emailAccountId: "acct-1",
  mailbox: "me@example.test",
  subject: `Subject ${id}`,
  from: "sam@example.test",
  snippet: "",
  date,
  unread: false,
  messageCount: 1,
});
const threads = [
  thread("t1", "2026-12-27T10:00:00Z"),
  thread("t2", "2026-12-26T10:00:00Z"),
  thread("t3", "2026-12-25T10:00:00Z"),
];

describe("Undo of Archive", () => {
  afterEach(cleanup);

  it("puts back only that conversation, in its place, and keeps other changes", async () => {
    const host = fakeHost({
      viewer_inbox: () =>
        ok({
          permissions,
          appUrl: "https://raven.test",
          accounts: [account],
          threads,
          pageTokens: {},
          failedAccounts: [],
        }),
      read_mail: () =>
        ok({
          permissions,
          emailAccount: account,
          threadId: "t2",
          messages: [
            {
              id: "m2",
              threadId: "t2",
              subject: "Subject t2",
              from: "sam@example.test",
              to: "me@example.test",
              cc: "",
              replyTo: "",
              date: "2026-12-26T10:00:00Z",
              snippet: "",
              body: "Hello",
              html: null,
              unread: false,
              draftId: null,
            },
          ],
        }),
      change_mail: () => ok({ applied: true }),
    });
    const undo = createUndo(60_000);
    const Wrapper = viewerWithNav(host, "emails", { undo });
    const Full = emails.Full;
    render(
      <Wrapper>
        <Full />
      </Wrapper>,
    );
    fireEvent.click(await screen.findByText("Subject t2"));
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() => expect(undo.state()?.label).toBe("Archived"));
    expect(screen.queryByText("Subject t2")).toBeNull();

    // Undo of the first alone: it comes back between its neighbours.
    expect(await undo.undo()).toBe(true);
    await screen.findByText("Subject t2");
    const order = () =>
      screen.getAllByText(/^Subject t\d$/).map((node) => node.textContent);
    expect(order()).toEqual(["Subject t1", "Subject t2", "Subject t3"]);

    // A second conversation archived next: Undo of it leaves the first as it is.
    fireEvent.click(screen.getByText("Subject t2"));
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() => expect(screen.queryByText("Subject t2")).toBeNull());
    fireEvent.click(await screen.findByText("Subject t3"));
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() => expect(screen.queryByText("Subject t3")).toBeNull());
    await waitFor(() => expect(undo.state()).not.toBeNull());
    expect(await undo.undo()).toBe(true);
    await screen.findByText("Subject t3");
    expect(order()).toEqual(["Subject t1", "Subject t3"]);
    expect(
      host.calls
        .filter((call) => call.name === "change_mail")
        .map((call) => `${call.args.threadId}:${call.args.action}`),
    ).toEqual([
      "t2:archive",
      "t2:unarchive",
      "t2:archive",
      "t3:archive",
      "t3:unarchive",
    ]);
  });
});
