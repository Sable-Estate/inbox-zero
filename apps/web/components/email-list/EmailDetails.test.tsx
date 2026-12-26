// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadMessage } from "@/components/email-list/types";

const { refuse, set, undoToast } = vi.hoisted(() => ({
  refuse: vi.fn(),
  set: vi.fn(),
  undoToast: vi.fn(),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/contact-linkedin", () => ({
  refuseContactLinkedinAction: { bind: () => refuse },
  setContactLinkedinAction: Object.assign(set, { bind: () => set }),
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: (
    fn: (...a: unknown[]) => unknown,
    opts?: { onSuccess?: (r: unknown) => void },
  ) => ({
    execute: async (input: unknown) => {
      const data = await fn(input);
      opts?.onSuccess?.({ data });
    },
    isExecuting: false,
  }),
}));
vi.mock("@/components/Toast", () => ({
  toastError: vi.fn(),
  toastUndo: undoToast,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    loading: _l,
    variant: _v,
    size: _s,
    ...rest
  }: Record<string, unknown>) => (
    <button {...(rest as object)}>{children as never}</button>
  ),
}));

import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import { EmailDetails } from "./EmailDetails";

const url = "https://www.linkedin.com/in/mia-made-up";
const lookup = vi.fn();

const message = {
  date: "2026-12-01T10:00:00Z",
  headers: {
    from: "Mia Made-Up <mia@example.invalid>",
    to: "me@example.invalid",
    date: "2026-12-01T10:00:00Z",
  },
} as unknown as ThreadMessage;

function show() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), fetcher: lookup }}>
      <EmailDetails message={message} />
    </SWRConfig>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  lookup.mockResolvedValue({
    contacts: {
      "mia@example.invalid": {
        contactId: "c1",
        linkedin: { url, from: "signature" },
      },
      "me@example.invalid": { contactId: "c2", linkedin: null },
    },
  });
  refuse.mockResolvedValue(undefined);
  set.mockImplementation(async (...args: unknown[]) => {
    const input = (args.length > 1 ? args[1] : args[0]) as { url: string };
    // the action answers with the address in its one form
    return { url: normalizeLinkedinUrl(input.url) };
  });
});
afterEach(cleanup);

describe("LinkedIn in the details of an email", () => {
  it("shows the icon as a link that opens a new tab safely", async () => {
    show();
    const link = await screen.findByRole("link", {
      name: /LinkedIn profile of Mia Made-Up/,
    });
    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(await screen.findAllByText("Add LinkedIn")).toHaveLength(1);
    expect(screen.getAllByText("Change")).toHaveLength(1);
  });

  it("Not this person: gone at once, and Undo brings it back", async () => {
    show();
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    fireEvent.click(screen.getByText("Not this person"));
    expect(
      screen.queryByRole("link", { name: /LinkedIn profile of Mia/ }),
    ).toBeNull();
    await waitFor(() =>
      expect(refuse).toHaveBeenCalledWith({ contactId: "c1", url }),
    );
    const { onUndo } = undoToast.mock.calls[0][0];
    await onUndo();
    expect(set).toHaveBeenCalledWith("account-1", { contactId: "c1", url });
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
  });

  it("a wrong form is said so and nothing is sent", async () => {
    show();
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    fireEvent.click(
      screen.getByLabelText("Add LinkedIn to me@example.invalid"),
    );
    fireEvent.change(
      screen.getByLabelText("LinkedIn profile address of me@example.invalid"),
      { target: { value: "https://www.linkedin.com/company/made-up" } },
    );
    fireEvent.click(screen.getByText("Save"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That is not a LinkedIn profile address.",
    );
    expect(set).not.toHaveBeenCalled();
  });

  it("by hand: a good address is saved", async () => {
    show();
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    fireEvent.click(
      screen.getByLabelText("Add LinkedIn to me@example.invalid"),
    );
    fireEvent.change(
      screen.getByLabelText("LinkedIn profile address of me@example.invalid"),
      { target: { value: "https://de.linkedin.com/in/Me-Made-Up?x=1" } },
    );
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(set).toHaveBeenCalledWith({
        contactId: "c2",
        url: "https://de.linkedin.com/in/Me-Made-Up?x=1",
      }),
    );
    await screen.findByRole("link", {
      name: /LinkedIn profile of me@example.invalid/,
    });
  });

  it("an address that is not of the one form is never made a link", async () => {
    lookup.mockResolvedValue({
      contacts: {
        "mia@example.invalid": {
          contactId: "c1",
          linkedin: { url: "javascript:alert(1)", from: "signature" },
        },
      },
    });
    show();
    await waitFor(() => expect(lookup).toHaveBeenCalled());
    await screen.findByText("Add LinkedIn");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("people the engine does not know get no controls", async () => {
    lookup.mockResolvedValue({ contacts: {} });
    show();
    await waitFor(() => expect(lookup).toHaveBeenCalled());
    expect(screen.queryByText("Add LinkedIn")).toBeNull();
    expect(screen.queryByText("Not this person")).toBeNull();
  });
});
