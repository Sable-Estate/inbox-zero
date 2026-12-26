/** @vitest-environment jsdom */

import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@lingui/react";
import { i18n } from "@lingui/core";
import { useWaitingActions } from "./use-waiting-actions";
import {
  clearAnsweredThreads,
  getAnsweredThreads,
  isWaitingHidden,
} from "@/store/answered-threads";

const mocks = vi.hoisted(() => ({
  popOutReply: vi.fn(),
  push: vi.fn(),
  finish: vi.fn(),
  undo: vi.fn(),
  prepare: vi.fn(),
  text: vi.fn(),
  toastUndo: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccount: { timezone: "UTC" } }),
}));
vi.mock("@/providers/ComposeModalProvider", () => ({
  useComposeModal: () => ({ popOutReply: mocks.popOutReply }),
}));
vi.mock("@/components/Toast", () => ({
  toastUndo: mocks.toastUndo,
  toastError: mocks.toastError,
  toastInfo: mocks.toastInfo,
}));
vi.mock("@/utils/actions/waiting", () => ({
  finishWaitingAction: mocks.finish,
  undoFinishWaitingAction: mocks.undo,
  prepareFollowUpAction: mocks.prepare,
  draftFollowUpTextAction: mocks.text,
}));

const row = { emailAccountId: "box-a", threadId: "t1", messageId: "m1" };
const message = {
  id: "m1",
  threadId: "t1",
  labelIds: ["SENT"],
  headers: {
    from: "Alias <sales@alias.example.com>",
    to: "Pat <pat@example.com>",
    cc: "Lee <lee@example.com>",
    subject: "Plan",
    date: "Mon, 21 Dec 2026 10:00:00 +0000",
    "message-id": "<m1@example.com>",
  },
  textPlain: "Hello",
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nProvider i18n={i18n}>{children}</I18nProvider>
);
const onChanged = vi.fn();
const setup = () =>
  renderHook(() => useWaitingActions({ onChanged }), { wrapper });
const lastReply = () => mocks.popOutReply.mock.calls.at(-1)?.[0];

describe("Today actions on a late row", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAnsweredThreads();
    i18n.loadAndActivate({ locale: "en", messages: {} });
    mocks.prepare.mockResolvedValue({ data: { status: "ready", message } });
    mocks.text.mockResolvedValue({ data: { html: "Hi Pat, any news?" } });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe("follow up", () => {
    it("opens the reply in the same conversation, to the same people, with the text", async () => {
      const { result } = setup();
      await act(() => result.current.followUp(row));
      const reply = lastReply();
      expect(reply).toMatchObject({
        emailAccountId: "box-a",
        draftMode: "reply",
        draftKeyMessageId: "m1",
        replyingToEmail: {
          threadId: "t1",
          messageId: "m1",
          to: "Pat <pat@example.com>",
          cc: "Lee <lee@example.com>",
          subject: "Plan",
          draftHtml: "Hi Pat, any news?",
        },
      });
      expect(reply.replyingToEmail.quotedContentHtml).toContain("Hello");
    });

    it("sends from the same address, also an alias", async () => {
      const { result } = setup();
      await act(() => result.current.followUp(row));
      expect(lastReply().replyingToEmail.fromHint).toBe(
        "Alias <sales@alias.example.com>",
      );
    });

    it("sends nothing and writes no text until it is pressed", async () => {
      setup();
      expect(mocks.text).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(mocks.popOutReply).not.toHaveBeenCalled();
    });

    it("opens the window without text when writing fails", async () => {
      mocks.text.mockRejectedValue(new Error("model down"));
      const { result } = setup();
      await act(() => result.current.followUp(row));
      expect(lastReply().replyingToEmail.draftHtml).toBe("");
    });

    it("opens the window without text with auto drafts off", async () => {
      mocks.text.mockResolvedValue({ data: { html: null } });
      const { result } = setup();
      await act(() => result.current.followUp(row));
      expect(lastReply().replyingToEmail.draftHtml).toBe("");
    });

    it("opens the window without text after ten seconds, and reuses a late text on the next press", async () => {
      vi.useFakeTimers();
      let finishWriting: (value: unknown) => void = () => undefined;
      mocks.text.mockReturnValueOnce(
        new Promise((resolve) => {
          finishWriting = resolve;
        }),
      );
      const { result } = setup();
      let pressed: Promise<void> = Promise.resolve();
      act(() => {
        pressed = result.current.followUp(row);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await pressed;
      });
      expect(lastReply().replyingToEmail.draftHtml).toBe("");

      await act(async () => {
        finishWriting({ data: { html: "Late text" } });
        await Promise.resolve();
      });
      await act(() => result.current.followUp(row));
      expect(lastReply().replyingToEmail.draftHtml).toBe("Late text");
      expect(mocks.text).toHaveBeenCalledTimes(1);
    });

    it("lets a press start a new request after a minute without an answer, and keeps a text that still comes", async () => {
      vi.useFakeTimers();
      let finishFirst: (value: unknown) => void = () => undefined;
      mocks.text
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
        )
        .mockReturnValueOnce(new Promise(() => undefined));
      const { result } = setup();
      let pressed: Promise<void> = Promise.resolve();
      act(() => {
        pressed = result.current.followUp(row);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await pressed;
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50_000);
      });
      act(() => {
        pressed = result.current.followUp(row);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await pressed;
      });
      expect(mocks.text).toHaveBeenCalledTimes(2);

      await act(async () => {
        finishFirst({ data: { html: "Very late text" } });
        await Promise.resolve();
      });
      await act(() => result.current.followUp(row));
      expect(lastReply().replyingToEmail.draftHtml).toBe("Very late text");
      expect(mocks.text).toHaveBeenCalledTimes(2);
    });

    it("clears the ten second timer once the text is there", async () => {
      vi.useFakeTimers();
      const { result } = setup();
      await act(() => result.current.followUp(row));
      expect(lastReply().replyingToEmail.draftHtml).toBe("Hi Pat, any news?");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a second press while the text is still being written starts nothing", async () => {
      vi.useFakeTimers();
      mocks.text.mockReturnValueOnce(new Promise(() => undefined));
      const { result } = setup();
      let pressed: Promise<void> = Promise.resolve();
      act(() => {
        pressed = result.current.followUp(row);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
        await pressed;
      });
      expect(mocks.popOutReply).toHaveBeenCalledTimes(1);
      await act(() => result.current.followUp(row));
      expect(mocks.text).toHaveBeenCalledTimes(1);
      expect(mocks.popOutReply).toHaveBeenCalledTimes(1);
    });

    it("shows that it is working, and a second press meanwhile does nothing", async () => {
      let finishPrepare: (value: unknown) => void = () => undefined;
      mocks.prepare.mockReturnValueOnce(
        new Promise((resolve) => {
          finishPrepare = resolve;
        }),
      );
      const { result } = setup();
      let first: Promise<void> = Promise.resolve();
      act(() => {
        first = result.current.followUp(row);
      });
      expect(result.current.busy).toEqual(["box-a:t1"]);
      await act(() => result.current.followUp(row));
      expect(mocks.prepare).toHaveBeenCalledTimes(1);
      await act(async () => {
        finishPrepare({ data: { status: "ready", message } });
        await first;
      });
      expect(result.current.busy).toEqual([]);
    });

    it("reuses the text when pressed twice on the same page", async () => {
      const { result } = setup();
      await act(() => result.current.followUp(row));
      await act(() => result.current.followUp(row));
      expect(mocks.text).toHaveBeenCalledTimes(1);
      expect(mocks.popOutReply).toHaveBeenCalledTimes(2);
      expect(lastReply().replyingToEmail.draftHtml).toBe("Hi Pat, any news?");
    });

    it("opens the conversation when the reminders already wrote a draft", async () => {
      mocks.prepare.mockResolvedValue({ data: { status: "draft-exists" } });
      const { result } = setup();
      await act(() => result.current.followUp(row));
      expect(mocks.push).toHaveBeenCalledWith("/box-a/mail?thread-id=t1");
      expect(mocks.popOutReply).not.toHaveBeenCalled();
      expect(mocks.text).not.toHaveBeenCalled();
    });

    it("says so and removes the row when an answer has arrived", async () => {
      mocks.prepare.mockResolvedValue({ data: { status: "answered" } });
      const { result } = setup();
      await act(() => result.current.followUp(row));
      expect(mocks.toastInfo).toHaveBeenCalledTimes(1);
      expect(isWaitingHidden(getAnsweredThreads(), "box-a:t1")).toBe(true);
      expect(mocks.popOutReply).not.toHaveBeenCalled();
    });

    it("says it could not open when the preparation fails", async () => {
      mocks.prepare.mockRejectedValue(new Error("down"));
      const { result } = setup();
      await act(() => result.current.followUp(row));
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      expect(mocks.popOutReply).not.toHaveBeenCalled();
    });
  });

  describe("done", () => {
    const changes = [
      { id: "a", followUpAppliedAt: "2026-12-26T10:00:00.000Z" },
    ];
    const hidden = () => isWaitingHidden(getAnsweredThreads(), "box-a:t1");

    it("removes the row at once and offers undo", async () => {
      mocks.finish.mockResolvedValue({ data: { changes } });
      const { result } = setup();
      await act(() => result.current.finish(row));
      expect(hidden()).toBe(true);
      expect(mocks.toastUndo).toHaveBeenCalledTimes(1);
      // The list is read again, so rows left behind the five shown come up.
      expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it("a second press while one runs does nothing", async () => {
      let finishRunning: (value: unknown) => void = () => undefined;
      mocks.finish.mockReturnValueOnce(
        new Promise((resolve) => {
          finishRunning = resolve;
        }),
      );
      const { result } = setup();
      let first: Promise<void> = Promise.resolve();
      act(() => {
        first = result.current.finish(row);
      });
      await act(() => result.current.finish(row));
      expect(mocks.finish).toHaveBeenCalledTimes(1);
      await act(async () => {
        finishRunning({ data: { changes } });
        await first;
      });
      expect(mocks.toastUndo).toHaveBeenCalledTimes(1);
    });

    it("shows no undo and lets the row leave quietly when the server changed nothing", async () => {
      mocks.finish.mockResolvedValue({ data: { changes: [] } });
      const { result } = setup();
      await act(() => result.current.finish(row));
      expect(hidden()).toBe(true);
      expect(mocks.toastUndo).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it("undo puts back what was changed and shows the row", async () => {
      mocks.finish.mockResolvedValue({ data: { changes } });
      mocks.undo.mockResolvedValue({ data: undefined });
      const { result } = setup();
      await act(() => result.current.finish(row));
      await act(() => mocks.toastUndo.mock.calls[0][0].onUndo());
      expect(mocks.undo).toHaveBeenCalledWith("box-a", {
        threadId: "t1",
        messageId: "m1",
        changes,
      });
      expect(hidden()).toBe(false);
      expect(onChanged).toHaveBeenCalledTimes(2);
    });

    it("undo after an answer keeps the row away and says so", async () => {
      mocks.finish.mockResolvedValue({ data: { changes } });
      mocks.undo.mockResolvedValue({ serverError: "An answer has come in" });
      const { result } = setup();
      await act(() => result.current.finish(row));
      await act(() => mocks.toastUndo.mock.calls[0][0].onUndo());
      expect(hidden()).toBe(true);
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
    });

    it("a failing action brings the row back with a short message", async () => {
      mocks.finish.mockResolvedValue({ serverError: "boom" });
      const { result } = setup();
      await act(() => result.current.finish(row));
      expect(hidden()).toBe(false);
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      expect(mocks.toastUndo).not.toHaveBeenCalled();
    });

    it("a rejected action brings the row back too", async () => {
      mocks.finish.mockRejectedValue(new Error("network"));
      const { result } = setup();
      await act(() => result.current.finish(row));
      expect(hidden()).toBe(false);
    });
  });
});
