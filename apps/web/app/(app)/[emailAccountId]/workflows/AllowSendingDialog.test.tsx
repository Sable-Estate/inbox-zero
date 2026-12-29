/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/workflows", () => ({
  hideWorkflowAction: vi.fn(),
  removeWorkflowAction: vi.fn(),
  switchWorkflowAction: vi.fn(),
  restoreWorkflowAction: vi.fn(),
  shareWorkflowAction: vi.fn(),
  copyWorkflowAction: vi.fn(),
  confirmWorkflowAction: vi.fn(),
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));

import type { WorkflowView } from "@/utils/workflows/view";
import { AllowSendingDialog } from "./AllowSendingDialog";

afterEach(cleanup);

type Line = WorkflowView["outgoingLines"][number];

const line = (over: Partial<Line>): Line => ({
  stepId: "s1",
  do: "send",
  to: ["me"],
  mailbox: { state: "linked", email: "first@example.com" },
  text: "Here is the list",
  ...over,
});

function open(
  lines: Line[],
  trigger: WorkflowView["trigger"] = {
    type: "new_item",
    match: { sources: ["gmail"], people: ["boss@example.com"] },
  },
  filtersHidden = false,
  mine = true,
) {
  const workflow = {
    id: "wf-1",
    version: 1,
    name: "Plan",
    trigger,
    outgoing_hash: "hash",
    mine,
    filtersHidden,
    outgoingLines: lines,
  } as unknown as WorkflowView;
  render(
    <SWRConfig
      value={{
        provider: () =>
          new Map([
            [
              "/api/user/workflows/options?emailAccountId=account-1",
              {
                data: {
                  tags: [
                    { id: "t1", name: "Invoices" },
                    { id: "t2", name: "Urgent" },
                  ],
                  projects: [{ id: "p1", name: "Move" }],
                },
              },
            ],
          ]),
      }}
    >
      <AllowSendingDialog
        workflow={workflow}
        onDone={vi.fn()}
        onNotNow={vi.fn()}
      />
    </SWRConfig>,
  );
  return screen.getAllByRole("listitem");
}

describe("the question before sending", () => {
  it("names what each step does, its words, to whom and from which mailbox", () => {
    const items = open([
      line({ stepId: "s1", do: "send", to: ["me"] }),
      line({
        stepId: "s2",
        do: "reply",
        to: ["sender"],
        text: "Thanks, got it",
        mailbox: { state: "linked", email: "second@example.com" },
      }),
      line({
        stepId: "s3",
        do: "forward",
        to: ["thread", "friend@example.com"],
        text: "For your eyes",
      }),
    ]);
    expect(items).toHaveLength(3);
    expect(within(items[0]).getByText("Sends a message")).toBeTruthy();
    expect(within(items[0]).getByText("To: you")).toBeTruthy();
    expect(within(items[0]).getByText("From: first@example.com")).toBeTruthy();
    expect(within(items[0]).getByText("Here is the list")).toBeTruthy();
    expect(within(items[1]).getByText("Replies")).toBeTruthy();
    expect(within(items[1]).getByText("To: the sender")).toBeTruthy();
    expect(within(items[1]).getByText("From: second@example.com")).toBeTruthy();
    expect(within(items[2]).getByText("Forwards the message")).toBeTruthy();
    expect(
      within(items[2]).getByText(
        "To: everyone in the conversation, friend@example.com",
      ),
    ).toBeTruthy();
  });

  it("says when it runs and for which items when the sender or the conversation gets something", () => {
    const items = open([
      line({ do: "reply", to: ["sender"] }),
      line({ stepId: "s2", to: ["me"] }),
    ]);
    expect(
      within(items[0]).getByText(
        "Runs when a new item arrives in gmail, from boss@example.com.",
      ),
    ).toBeTruthy();
    expect(within(items[1]).queryByText(/Runs when/)).toBeNull();
  });

  it("says the same for the conversation, and for any new item", () => {
    const items = open([line({ do: "reply", to: ["thread"] })], {
      type: "new_item",
      match: {},
    });
    expect(
      within(items[0]).getByText("Runs when any new item arrives."),
    ).toBeTruthy();
  });

  it("says the items are narrowed by tags when a colleague's tags are not shown", () => {
    const items = open(
      [line({ do: "reply", to: ["sender"] })],
      { type: "new_item", match: {} },
      true,
    );
    expect(
      within(items[0]).getByText("Runs when a new item arrives with its tags."),
    ).toBeTruthy();
  });

  it("names the tags and the project of the condition for the owner's own workflow", () => {
    const items = open([line({ do: "reply", to: ["sender"] })], {
      type: "new_item",
      match: { tags: ["t1", "t2"], subject_id: "p1" },
    });
    expect(
      within(items[0]).getByText(
        "Runs when a new item arrives with the tags Invoices, Urgent, in the project Move.",
      ),
    ).toBeTruthy();
  });

  it("keeps 'with its tags' for a colleague's workflow", () => {
    const items = open(
      [line({ do: "reply", to: ["sender"] })],
      { type: "new_item", match: {} },
      true,
      false,
    );
    expect(
      within(items[0]).getByText("Runs when a new item arrives with its tags."),
    ).toBeTruthy();
  });

  it("reads a row of the list in full before it asks, so the mailbox and the tags are right", async () => {
    const row = {
      id: "wf-1",
      version: 1,
      mine: null,
      filtersHidden: false,
      outgoing_hash: "hash",
      trigger: { type: "new_item", match: {} },
      outgoingLines: [
        line({ do: "reply", to: ["sender"], mailbox: { state: "none" } }),
      ],
    } as unknown as WorkflowView;
    const full = {
      ...row,
      mine: true,
      trigger: { type: "new_item", match: { tags: ["t1"] } },
      outgoingLines: [line({ do: "reply", to: ["sender"] })],
    };
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          fetcher: async () => ({ ok: true, value: { workflow: full } }),
        }}
      >
        <AllowSendingDialog
          workflow={row}
          onDone={vi.fn()}
          onNotNow={vi.fn()}
        />
      </SWRConfig>,
    );
    expect(await screen.findByText("From: first@example.com")).toBeTruthy();
    expect(
      screen.getByText("Runs when a new item arrives with its tags."),
    ).toBeTruthy();
    expect(screen.queryByText(/the mailbox it runs in/)).toBeNull();
  });

  it("never calls a mailbox that isn't linked 'your mailbox'", () => {
    const items = open([
      line({ mailbox: { state: "unlinked" } }),
      line({ stepId: "s2", mailbox: { state: "none" } }),
    ]);
    expect(
      within(items[0]).getByText("From: a mailbox that isn't linked any more"),
    ).toBeTruthy();
    expect(screen.queryByText(/your mailbox/)).toBeNull();
  });

  it("names a post or invite step with 'Not possible yet'", () => {
    const items = open([
      line({ do: "post", to: ["channel"], mailbox: { state: "none" } }),
      line({ stepId: "s2", do: "invite", mailbox: { state: "none" } }),
    ]);
    expect(within(items[0]).getByText("Posts a message")).toBeTruthy();
    expect(within(items[0]).getAllByText("Not possible yet")).toHaveLength(1);
    expect(within(items[1]).getByText("Sends an invite")).toBeTruthy();
    expect(within(items[1]).getAllByText("Not possible yet")).toHaveLength(1);
  });
});
