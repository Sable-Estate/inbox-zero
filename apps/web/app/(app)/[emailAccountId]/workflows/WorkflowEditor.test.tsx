/** @vitest-environment jsdom */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ save: vi.fn(), push: vi.fn() }));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: server.push }),
}));
vi.mock("@/utils/actions/workflows", () => ({
  saveWorkflowAction: (_a: string, i: unknown) => server.save(i),
  hideWorkflowAction: vi.fn(),
  removeWorkflowAction: vi.fn(),
  switchWorkflowAction: vi.fn(),
  restoreWorkflowAction: vi.fn(),
  shareWorkflowAction: vi.fn(),
  copyWorkflowAction: vi.fn(),
  confirmWorkflowAction: vi.fn(),
  cleanUpGoneWorkflowAction: vi.fn(),
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({}));

import type { DraftWorkflow } from "@/utils/workflows/draft/types";
import { WorkflowEditor } from "./WorkflowEditor";

const twoMailboxes = {
  mailboxes: [
    {
      connectionId: "conn-a",
      source: "gmail",
      emailAccountId: "ea-a",
      email: "a@mail.example.test",
    },
    {
      connectionId: "conn-b",
      source: "microsoft_mail",
      emailAccountId: "ea-b",
      email: "b@mail.example.test",
    },
  ],
  tags: [],
  sources: [],
  projects: [],
};

const initial: DraftWorkflow = {
  name: "Thanks",
  kind: "workflow",
  trigger: { type: "hand" },
  steps: [
    {
      id: "s1",
      do: "send",
      instruction: "Send a short thanks.",
      to: ["me"],
      source: "gmail",
      connection_id: "conn-gone",
    },
  ],
};

let options: Promise<unknown>;

function mount() {
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        fetcher: () => options,
        dedupingInterval: 0,
      }}
    >
      <WorkflowEditor initial={initial} />
    </SWRConfig>,
  );
}

beforeEach(() => {
  server.save.mockResolvedValue({
    data: {
      ok: true,
      value: { id: "wf-1", version: 1, outgoing: false, confirmed: true },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the step list boxes", () => {
  it("keeps the text clear of the arrow of the box", async () => {
    options = Promise.resolve(twoMailboxes);
    mount();
    const box = await screen.findByLabelText("Step 1: what to do");
    expect(box.className).toContain("pr-8");
  });
});

describe("the editor's Save", () => {
  it("is disabled while the list of mailboxes loads, and saves nothing", async () => {
    let release: (value: unknown) => void = () => {};
    options = new Promise((resolve) => {
      release = resolve;
    });
    mount();
    const save = screen.getByRole("button", { name: "Save" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(save);
    expect(server.save).not.toHaveBeenCalled();
    release(twoMailboxes);
    await waitFor(() =>
      expect((save as HTMLButtonElement).disabled).toBe(false),
    );
  });

  it("asks which mailbox when a sending step lost its own and two are linked, then saves with the one chosen", async () => {
    options = Promise.resolve(twoMailboxes);
    mount();
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() =>
      expect((save as HTMLButtonElement).disabled).toBe(false),
    );

    fireEvent.click(save);
    await screen.findByText("The mailbox it uses isn't linked any more");
    expect(server.save).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "conn-b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(server.save).toHaveBeenCalledTimes(1));
    expect(server.save.mock.calls[0][0].content.steps[0]).toMatchObject({
      id: "s1",
      do: "send",
      source: "microsoft_mail",
      connection_id: "conn-b",
      to: ["me"],
    });
    await waitFor(() => expect(server.push).toHaveBeenCalled());
  });
});
