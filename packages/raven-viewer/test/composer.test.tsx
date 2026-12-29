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
import { keepDraft, loadKeptDraft } from "../src/views/emails/draft-store";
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
    await waitFor(() => {
      const kept = JSON.parse(
        window.localStorage.getItem("raven-viewer.drafts.v3") ?? "{}",
      );
      expect(Object.keys(kept.drafts)).toEqual([]);
      expect(kept.finished["reply:m1"].how).toBe("sent");
    });
  });

  it("sends only from the Send button; Enter in To, Cc or Subject moves on", async () => {
    const host = fakeHost({
      send_mail: () => ok({ sent: false, confirmationId: "c" }),
    });
    mount(host);
    const order = ["To", "Cc", "Subject", "Message"];
    for (const [index, name] of order.slice(0, 3).entries()) {
      const field = screen.getByLabelText(name);
      field.focus();
      const notCancelled = fireEvent.keyDown(field, { key: "Enter" });
      expect(notCancelled).toBe(false);
      expect(document.activeElement).toBe(
        screen.getByLabelText(order[index + 1]),
      );
    }
    // Even a submit of the form itself, as a phone's Go key makes, sends nothing.
    fireEvent.submit(
      screen.getByLabelText("To").closest("form") as HTMLFormElement,
    );
    expect(host.count("send_mail")).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(host.count("send_mail")).toBeGreaterThan(0));
  });

  it("closes the fields after Sent", async () => {
    const host = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? ok({ sent: true, status: "sent" })
          : ok({ sent: false, confirmationId: "c" }),
    });
    mount(host);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Sent");
    expect((screen.getByLabelText("To") as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByLabelText("Message") as HTMLTextAreaElement).disabled,
    ).toBe(true);
  });

  it("Discard removes the draft saved in the mailbox and the kept copy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const host = fakeHost({
      save_mail_draft: () => ok({ draftId: "draft-1", sent: false }),
      delete_draft: () => ok({ deleted: true }),
    });
    mount(host);
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "Noon works. See you." },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(host.count("delete_draft")).toBe(1));
    expect(host.calls.find((c) => c.name === "delete_draft")?.args).toEqual({
      emailAccountId: "acct-1",
      draftId: "draft-1",
    });
    const kept = JSON.parse(
      window.localStorage.getItem("raven-viewer.drafts.v3") ?? "{}",
    );
    expect(kept.drafts["reply:m1"]).toBeUndefined();
  });

  it("goes on with the send when Back is pressed while sending", async () => {
    let release: () => void = () => undefined;
    let waiting = false;
    const host = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? ok({ sent: true, status: "sent" })
          : ok({ sent: false, confirmationId: "c" }),
    });
    const slow = host.callTool.bind(host);
    host.callTool = async (name, args, options) => {
      if (name === "send_mail" && args.confirmationId)
        await new Promise<void>((resolve) => {
          waiting = true;
          release = resolve;
        });
      return slow(name, args, options);
    };
    const sent = vi.fn();
    const Wrapper = viewerFor(host);
    const view = render(
      <Wrapper>
        <Composer seed={seed} onClose={() => undefined} onSent={sent} />
      </Wrapper>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(waiting).toBe(true));
    view.unmount();
    await act(async () => release());
    await waitFor(() => expect(sent).toHaveBeenCalled());
    const kept = JSON.parse(
      window.localStorage.getItem("raven-viewer.drafts.v3") ?? "{}",
    );
    expect(kept.finished["reply:m1"].how).toBe("sent");
  });

  it("two views of one draft keep one mutationId, and one sees the other's draft", async () => {
    let answers = 0;
    const host = fakeHost({
      send_mail: (args) => {
        if (!args.confirmationId)
          return ok({ sent: false, confirmationId: "c" });
        answers += 1;
        return new HostError("closed", "channel lost");
      },
    });
    const first = mount(host);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText(/could not confirm/i);
    expect(answers).toBe(2);
    first.unmount();
    // A second view that was open before the send learns of it and offers only a check.
    mount(host);
    await screen.findByText(/could not confirm/i);
    expect(new Set(host.calls.map((call) => call.args.mutationId)).size).toBe(
      1,
    );
  });

  it("a view open next to another follows its Sent", async () => {
    const hostA = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? ok({ sent: true, status: "sent" })
          : ok({ sent: false, confirmationId: "c" }),
    });
    const hostB = fakeHost({});
    const a = mount(hostA);
    const WrapperB = viewerFor(hostB);
    const onSent = vi.fn();
    render(
      <WrapperB>
        <Composer seed={seed} onClose={() => undefined} onSent={onSent} />
      </WrapperB>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Send" })[0]);
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(hostB.count("send_mail")).toBe(0);
    a.unmount();
  });

  it("keeps a draft for 7 days only", () => {
    const now = Date.now();
    keepDraft(seed, now - 8 * 24 * 60 * 60 * 1000);
    expect(loadKeptDraft(seed.key)).toBeNull();
    keepDraft(seed, now - 6 * 24 * 60 * 60 * 1000);
    expect(loadKeptDraft(seed.key)?.to).toBe(seed.to);
  });

  it("merges per draft: a write of one draft does not undo another view's draftId", () => {
    keepDraft({ ...seed, draftId: "draft-9" });
    keepDraft({ ...seed, body: "Changed" });
    expect(loadKeptDraft(seed.key)).toMatchObject({
      body: "Changed",
      draftId: "draft-9",
    });
  });

  it("reopens an unclear reply with the text that was sent, and a check asks about that mail", async () => {
    const host = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? new HostError("timeout", "no answer")
          : ok({ sent: false, confirmationId: "c" }),
    });
    const first = mount(host);
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "Noon works. See you there." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText(/could not confirm/i);
    first.unmount();

    // Reply on the same mail makes a fresh seed with the same key.
    mount(host);
    await screen.findByText(/could not confirm/i);
    expect(
      (screen.getByLabelText("Message") as HTMLTextAreaElement).value,
    ).toBe("Noon works. See you there.");
    host.calls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(host.count("send_mail")).toBeGreaterThan(0));
    expect(
      host.calls.every(
        (call) => call.args.body === "Noon works. See you there.",
      ),
    ).toBe(true);
  });

  it("starts a second reply to the same mail clean after the first was sent", async () => {
    const host = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? ok({ sent: true, status: "sent" })
          : ok({ sent: false, confirmationId: "c" }),
    });
    const first = mount(host);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Sent");
    first.unmount();
    mount(host);
    expect(screen.queryByText("Sent")).toBeNull();
    expect((screen.getByLabelText("To") as HTMLInputElement).disabled).toBe(
      false,
    );
  });

  it("follows a Sent that another view stored, through the storage event", async () => {
    const host = fakeHost({});
    const onSent = vi.fn();
    const Wrapper = viewerFor(host);
    render(
      <Wrapper>
        <Composer seed={seed} onClose={() => undefined} onSent={onSent} />
      </Wrapper>,
    );
    window.localStorage.setItem(
      "raven-viewer.drafts.v3",
      JSON.stringify({
        drafts: {},
        attempts: {},
        finished: { "reply:m1": { how: "sent", at: Date.now() } },
        last: null,
      }),
    );
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "raven-viewer.drafts.v3" }),
      );
    });
    await screen.findByText("Sent");
    expect(onSent).toHaveBeenCalled();
    expect((screen.getByLabelText("To") as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});
