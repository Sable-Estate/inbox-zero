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

const { refuse, set, undo, undoToast, toastError } = vi.hoisted(() => ({
  toastError: vi.fn(),
  refuse: vi.fn(),
  set: vi.fn(),
  undo: vi.fn(),
  undoToast: vi.fn(),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/utils/actions/contact-linkedin", () => ({
  refuseContactLinkedinAction: { bind: () => refuse },
  setContactLinkedinAction: Object.assign(set, { bind: () => set }),
  undoContactLinkedinAction: undo,
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: (
    fn: (...a: unknown[]) => Promise<{ data?: unknown; serverError?: string }>,
    opts?: {
      onSuccess?: (r: unknown) => void;
      onError?: (r: unknown) => void;
    },
  ) => {
    const executeAsync = async (input: unknown) => {
      const result = await fn(input);
      if (result.serverError) opts?.onError?.({ error: result });
      else opts?.onSuccess?.({ data: result.data });
      return result;
    };
    return { execute: executeAsync, executeAsync, isExecuting: false };
  },
}));
vi.mock("@/components/Toast", () => ({
  toastError,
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
  refuse.mockResolvedValue({ data: { decisionId: "d1" } });
  undo.mockResolvedValue({});
  set.mockImplementation(async (...args: unknown[]) => {
    const input = (args.length > 1 ? args[1] : args[0]) as { url: string };
    // the action answers with the address in its one form
    return { data: { url: normalizeLinkedinUrl(input.url) } };
  });
});
afterEach(cleanup);

describe("Open contact in the details of an email", () => {
  it("is offered beside a person the engine knows, by the id its lookup returned", async () => {
    show();
    const links = await screen.findAllByRole("link", { name: "Open contact" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/account-1/contacts/c1",
      "/account-1/contacts/c2",
    ]);
  });

  it("is not offered without a lookup", async () => {
    lookup.mockResolvedValue({ contacts: {} });
    show();
    await screen.findByText("Mia Made-Up");
    expect(screen.queryByRole("link", { name: "Open contact" })).toBeNull();
  });
});

describe("Undo of a hand-set LinkedIn address", () => {
  it("goes by the decision's id", async () => {
    set.mockResolvedValue({
      data: {
        url: normalizeLinkedinUrl("linkedin.com/in/new-one"),
        decisionId: "d9",
      },
    });
    show();
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    fireEvent.click(screen.getAllByText("Add LinkedIn")[0]);
    fireEvent.change(screen.getByLabelText(/LinkedIn profile address of/), {
      target: { value: "linkedin.com/in/new-one" },
    });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(undoToast).toHaveBeenCalled());
    await undoToast.mock.calls[0][0].onUndo();
    expect(undo).toHaveBeenCalledWith("account-1", { decisionId: "d9" });
  });
});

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
    expect(undo).toHaveBeenCalledWith("account-1", { decisionId: "d1" });
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
  });

  it("Not this person: a refusal the engine did not take brings the address back", async () => {
    refuse.mockResolvedValue({ serverError: "This could not be saved." });
    show();
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    fireEvent.click(screen.getByText("Not this person"));
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    expect(toastError).toHaveBeenCalledWith({
      description: "This could not be saved.",
    });
    const { onUndo } = undoToast.mock.calls[0][0];
    await onUndo();
    expect(undo).not.toHaveBeenCalled();
  });

  it("Undo waits for the refusal before it lifts it", async () => {
    let settle: (value: object) => void = () => {};
    refuse.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    show();
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    fireEvent.click(screen.getByText("Not this person"));
    const { onUndo } = undoToast.mock.calls[0][0];
    const undone = onUndo();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(undo).not.toHaveBeenCalled();
    settle({ data: { decisionId: "d1" } });
    await undone;
    expect(undo).toHaveBeenCalledWith("account-1", { decisionId: "d1" });
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
  });

  it("Undo that the engine did not take leaves the address gone and says so", async () => {
    show();
    await screen.findByRole("link", { name: /LinkedIn profile of Mia/ });
    fireEvent.click(screen.getByText("Not this person"));
    undo.mockResolvedValue({ serverError: "This could not be saved." });
    const { onUndo } = undoToast.mock.calls[0][0];
    await onUndo();
    expect(toastError).toHaveBeenCalledWith({
      description: "This could not be saved.",
    });
    expect(
      screen.queryByRole("link", { name: /LinkedIn profile of Mia/ }),
    ).toBeNull();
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
    expect(screen.queryByRole("link", { name: /LinkedIn/ })).toBeNull();
  });

  it("people the engine does not know get no controls", async () => {
    lookup.mockResolvedValue({ contacts: {} });
    show();
    await waitFor(() => expect(lookup).toHaveBeenCalled());
    expect(screen.queryByText("Add LinkedIn")).toBeNull();
    expect(screen.queryByText("Not this person")).toBeNull();
  });
});
