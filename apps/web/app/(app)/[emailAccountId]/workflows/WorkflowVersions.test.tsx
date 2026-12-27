/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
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

import { WorkflowVersions } from "./WorkflowVersions";

const version = (n: number, createdAt?: string) => ({
  id: "wf-1",
  version: n,
  name: "Weekly invoices",
  trigger: { type: "hand" },
  steps: [{ id: "s1", do: "find", instruction: "Open invoices" }],
  created_at: createdAt,
});

afterEach(cleanup);

describe("earlier versions", () => {
  it("show the date each one was saved", async () => {
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          fetcher: async () => ({
            ok: true,
            value: [
              version(2, "2026-12-21T09:30:00.000Z"),
              version(1, "2026-12-20T08:00:00.000Z"),
            ],
          }),
        }}
      >
        <WorkflowVersions workflowId="wf-1" />
      </SWRConfig>,
    );
    const shown = (iso: string) =>
      new Intl.DateTimeFormat("en", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(iso));
    expect(
      await screen.findByText(new RegExp(shown("2026-12-21T09:30:00.000Z"))),
    ).toBeTruthy();
    expect(
      screen.getByText(new RegExp(shown("2026-12-20T08:00:00.000Z"))),
    ).toBeTruthy();
  });
});
