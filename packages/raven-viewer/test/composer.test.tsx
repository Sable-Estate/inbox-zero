import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostError } from "../src/host";
import type { ComposeSeed } from "../src/views/emails/compose-seed";
import { Composer } from "../src/views/emails/composer";
import { fakeHost, ok } from "./fake-host";
import { viewerFor } from "./viewer-context";

const seed: ComposeSeed = {
  key: "reply:m1",
  emailAccountId: "acct-1",
  to: "sam@example.test",
  cc: "",
  subject: "Re: Lunch",
  body: "Noon works.",
  replyToMessageId: "m1",
};

function mount(host: ReturnType<typeof fakeHost>) {
  const Wrapper = viewerFor(host);
  return render(
    <Wrapper>
      <Composer
        seed={seed}
        onClose={() => undefined}
        onSent={() => undefined}
      />
    </Wrapper>,
  );
}

describe("the composer", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("cannot send a second time after leaving an unclear send and coming back", async () => {
    let lost = true;
    const host = fakeHost({
      send_mail: (args) => {
        if (!args.confirmationId)
          return ok({ sent: false, confirmationId: "conf-1" });
        return lost
          ? new HostError("timeout", "no answer")
          : ok({ sent: true, status: "sent" });
      },
    });
    const first = mount(host);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText(/could not confirm/i);
    first.unmount();

    // A new view of the same draft: the fields are locked and Send is not offered again.
    mount(host);
    await screen.findByText(/could not confirm/i);
    expect(
      (screen.getByLabelText("Message") as HTMLTextAreaElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Send" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    lost = false;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await screen.findByText("Sent");
    const mutationIds = new Set(host.calls.map((call) => call.args.mutationId));
    expect(mutationIds.size).toBe(1);
    const previews = host.calls.filter((call) => !call.args.confirmationId);
    expect(previews).toHaveLength(1);
  });

  it("waits for a save that is running before it sends, and makes one draft", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let finishSave: (value: unknown) => void = () => undefined;
    const host = fakeHost({
      save_mail_draft: () => ok({ draftId: "draft-1", sent: false }),
      send_mail: (args) =>
        args.confirmationId
          ? ok({ sent: true, status: "sent" })
          : ok({ sent: false, confirmationId: "c" }),
    });
    const slow = host.callTool.bind(host);
    host.callTool = async (name, args, options) => {
      if (name === "save_mail_draft" && host.count("save_mail_draft") === 0) {
        host.calls.push({ name, args });
        await new Promise((resolve) => {
          finishSave = resolve;
        });
        host.calls.pop();
      }
      return slow(name, args, options);
    };
    mount(host);
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "Noon works. See you." },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(host.count("send_mail")).toBe(0);
    await act(async () => {
      finishSave(undefined);
    });
    await screen.findByText("Sent");
    expect(host.count("save_mail_draft")).toBe(1);
    const confirmed = host.calls.find(
      (call) => call.name === "send_mail" && call.args.confirmationId,
    );
    expect(confirmed?.args.draftId).toBe("draft-1");
    // The draft of a sent mail is not offered again.
    await waitFor(() =>
      expect(
        window.localStorage.getItem("raven-viewer.drafts.v2") ?? "",
      ).not.toContain('reply:m1":{'),
    );
  });
});
