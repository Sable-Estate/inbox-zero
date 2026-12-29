// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) => <span data-image={props.src} />,
}));
vi.mock("@/components/Toast", () => ({ toastError: vi.fn() }));
vi.mock("@/utils/account-linking", () => ({ getAccountLinkingUrl: vi.fn() }));
vi.mock("@/utils/redirect", () => ({ redirectToSafeUrl: vi.fn() }));
vi.mock("@/utils/actions/imap", () => ({
  linkImapMailboxAction: vi.fn(),
  reconnectImapMailboxAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ isExecuting: false, executeAsync: vi.fn() }),
}));

import { AddAccount } from "./AddAccount";

afterEach(cleanup);

describe("AddAccount", () => {
  it("draws no empty line when there is no billing text", () => {
    const { container } = render(<AddAccount helperText={null} />);
    expect(container.querySelector("p")).toBeNull();
  });

  it("shows the billing text when there is one", () => {
    const { container } = render(
      <AddAccount helperText="Extra mailboxes cost" />,
    );
    expect(container.querySelector("p")?.textContent).toBe(
      "Extra mailboxes cost",
    );
  });
});
