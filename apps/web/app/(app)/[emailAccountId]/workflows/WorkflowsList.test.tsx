/** @vitest-environment jsdom */

import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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

import { WorkflowsList } from "./WorkflowsList";

const wf = (n: number, over: Record<string, unknown> = {}) => ({
  id: `wf-${n}`,
  version: 1,
  name: `Workflow ${String(n).padStart(3, "0")}`,
  kind: "workflow",
  trigger: { type: "schedule", days: [1], time: "08:00", time_zone: "UTC" },
  steps: [{ id: "s1", do: "find", instruction: "Open invoices" }],
  app: "raven-elite",
  outgoing: false,
  outgoing_hash: null,
  confirmed: true,
  state: "ready",
  missing_mailboxes: [],
  outgoingLines: [],
  mine: null,
  ...over,
});

function mount(
  list: unknown,
  lastRuns: (url: string) => Promise<unknown> = async () => ({
    ok: true,
    value: [],
  }),
) {
  vi.stubGlobal("fetch", async (url: string) => ({
    json: () => lastRuns(String(url)),
  }));
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        fetcher: async (key: string) =>
          key === "/api/user/workflows" ? list : null,
        dedupingInterval: 0,
      }}
    >
      <WorkflowsList />
    </SWRConfig>,
  );
}
const ok = (workflows: unknown[], settingUp = false) => ({
  ok: true,
  value: { workflows, settingUp },
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("workflows list", () => {
  it("says one sentence and offers New workflow when empty", async () => {
    mount(ok([]));
    expect(
      await screen.findByText(
        "A workflow is a list of steps that run for you.",
      ),
    ).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "New workflow" })).toHaveLength(
      1,
    );
  });

  it("has one row for each, with name, one line, a switch outside the link", async () => {
    mount(ok([wf(1), wf(2, { state: "off" })]));
    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const first = within(rows[0]);
    const link = first.getByRole("link");
    expect(link.textContent).toContain("Workflow 001");
    expect(link.textContent).toContain("Every Monday at 08:00 · Open invoices");
    expect(link.textContent).toContain("Not run yet");
    const toggle = first.getByRole("switch");
    expect(link.contains(toggle)).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(
      within(rows[1]).getByRole("switch").getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("says 'Shared with you' for a colleague's workflow once the owner probe is in", async () => {
    mount(ok([wf(1)]), async () => ({
      ok: true,
      value: [{ id: "wf-1", mine: false, last: { state: "none" } }],
    }));
    expect(await screen.findByText(/Shared with you/)).toBeTruthy();
  });

  it("shows 'Needs your OK again' with Allow sending, and the unlinked mailbox with Choose another", async () => {
    mount(
      ok([
        wf(1, {
          state: "needs_confirmation",
          outgoing: true,
          outgoing_hash: "h",
          confirmed: false,
        }),
        wf(2, { missing_mailboxes: [{ connection_id: "c", source: "gmail" }] }),
      ]),
      async () => ({
        ok: true,
        value: [
          { id: "wf-1", mine: true, last: { state: "none" } },
          { id: "wf-2", mine: true, last: { state: "none" } },
        ],
      }),
    );
    expect(await screen.findByText("Needs your OK again")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Allow sending/ })).toBeTruthy();
    expect(
      screen.getByText("The mailbox it uses isn't linked any more"),
    ).toBeTruthy();
    expect(
      await screen.findByRole("link", { name: "Choose another" }),
    ).toBeTruthy();
  });

  it("shows 100 workflows before any last run has come", async () => {
    const hold = new Promise(() => {});
    mount(ok(Array.from({ length: 100 }, (_, i) => wf(i))), () => hold);
    await waitFor(() =>
      expect(screen.getAllByRole("listitem")).toHaveLength(100),
    );
    expect(screen.getAllByText("Not run yet")).toHaveLength(100);
  });

  it("asks for the last runs five at a time", async () => {
    const urls: string[] = [];
    mount(ok(Array.from({ length: 12 }, (_, i) => wf(i))), async (url) => {
      urls.push(url);
      return { ok: true, value: [] };
    });
    await waitFor(() => expect(urls).toHaveLength(3));
    expect(urls.map((u) => u.split("ids=")[1].split(",").length)).toEqual([
      5, 5, 2,
    ]);
  });

  it.each([
    ["engine off", { ok: false, problem: "off" }],
    ["the engine answers 404", { ok: false, problem: "gone" }],
  ])("says 'Workflows aren't available here' for %s", async (_n, answer) => {
    mount(answer);
    expect(
      await screen.findByText("Workflows aren't available here"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("says it couldn't load, with Try again, when the engine isn't reachable", async () => {
    mount({ ok: false, problem: "unreachable" });
    expect(
      await screen.findByText("Couldn't load your workflows"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
