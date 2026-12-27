// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListThread } from "./types";
import {
  type ThreadActionTarget,
  useThreadActions,
} from "./use-thread-actions";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";

const notifications = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));
const mail = vi.hoisted(() => ({
  client: {
    cancelOperation: vi.fn(),
    observeConversation: vi.fn(),
    getDiagnostics: vi.fn(),
    submitConversations: vi.fn(),
    submitMetadata: vi.fn(),
  },
}));

vi.mock("sonner", () => ({ toast: notifications }));
const toasts = vi.hoisted(() => ({
  releaseLatestToastUndo: vi.fn(),
  toastUndo: vi.fn(),
}));

vi.mock("@/components/Toast", () => toasts);
vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => mail.client,
}));

describe("useThreadActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mail.client.getDiagnostics.mockResolvedValue({ revision: 1 });
    mail.client.submitConversations.mockResolvedValue({ status: "queued" });
    mail.client.submitMetadata.mockResolvedValue({ status: "queued" });
    mail.client.observeConversation.mockImplementation(() =>
      conversationHandle(null),
    );
    mail.client.cancelOperation.mockResolvedValue({ status: "cancelled" });
  });

  it("archives through the engine with the observed revision", async () => {
    const { result } = renderActions();
    await act(() => result.current.archive(["thread"]));
    expect(mail.client.submitConversations).toHaveBeenCalledWith({
      accountId: "account",
      commandId: expect.any(String),
      conversations: [{ accountId: "account", conversationId: "thread" }],
      change: { kind: "archive" },
      observedRevision: 1,
    });
  });

  it("archives a multi-thread selection as one engine command", async () => {
    const threads = [
      createThread(["INBOX"], "one"),
      createThread(["INBOX"], "two"),
    ];
    const { result } = renderActions({ threads });
    let archived: string[] = [];
    await act(async () => {
      archived = await result.current.archive(threads.map((t) => t.id));
    });
    expect(archived).toHaveLength(2);
    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        conversations: [
          { accountId: "account", conversationId: "one" },
          { accountId: "account", conversationId: "two" },
        ],
      }),
    );
  });

  it("submits one command per account for a combined inbox selection", async () => {
    const threads = [
      { ...createThread(["INBOX"], "shared"), account: { id: "work" } },
      { ...createThread(["INBOX"], "shared"), account: { id: "home" } },
    ] as unknown as ListThread[];
    const { result } = renderActions({ threads });
    let archived: string[] = [];
    await act(async () => {
      archived = await result.current.archive(["work:shared", "home:shared"]);
    });
    expect(archived).toEqual(["work:shared", "home:shared"]);
    expect(
      mail.client.submitConversations.mock.calls.map(([command]) => ({
        accountId: command.accountId,
        conversations: command.conversations,
      })),
    ).toEqual([
      {
        accountId: "work",
        conversations: [{ accountId: "work", conversationId: "shared" }],
      },
      {
        accountId: "home",
        conversations: [{ accountId: "home", conversationId: "shared" }],
      },
    ]);

    await act(() => result.current.undo());
    expect(
      mail.client.cancelOperation.mock.calls.map(([key]) => key.accountId),
    ).toEqual(["work", "home"]);
  });

  it("undoes an already-running multi-thread archive with one unarchive command", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [
      createThread(["INBOX"], "one"),
      createThread(["INBOX"], "two"),
    ];
    const { result } = renderActions({ threads });
    await act(() => result.current.archive(threads.map((t) => t.id)));
    mail.client.submitConversations.mockClear();
    let restored: string[] = [];
    await act(async () => {
      restored = await result.current.undo();
    });
    expect(restored).toHaveLength(2);
    expect(mail.client.cancelOperation).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: { kind: "unarchive" },
        conversations: [
          { accountId: "account", conversationId: "one" },
          { accountId: "account", conversationId: "two" },
        ],
      }),
    );
  });

  it("moves an archived thread to the inbox and undoes it by archiving again", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const { result } = renderActions({ threads: [createThread(["SENT"])] });
    await act(() => result.current.moveToInbox(["thread"]));
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "unarchive" } }),
    );
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "archive" } }),
    );
  });

  it("puts a trashed thread back into the inbox and undoes it by deleting again", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const { result } = renderActions({ threads: [createThread(["TRASH"])] });
    await act(() => result.current.putBack(["thread"], "trash"));
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "restore_from_trash" } }),
    );
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "trash" } }),
    );
  });

  describe("undo of a delete", () => {
    async function deleteAndUndo(messages: HandleMessage[] | null) {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle(messages),
      );
      const { result } = renderActions();
      await act(() => result.current.trash(["thread"]));
      mail.client.submitConversations.mockClear();
      await act(() => result.current.undo());
    }

    it("gives a mail that was in the inbox its place back", async () => {
      await deleteAndUndo([{ id: "m1", roles: ["inbox"] }]);
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          change: { kind: "restore_from_trash", toInbox: false },
        }),
      );
      expect(mail.client.submitMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "account",
          change: { kind: "unarchive" },
          targets: [{ accountId: "account", messageId: "m1" }],
        }),
      );
    });

    it("leaves an archived mail out of the inbox", async () => {
      await deleteAndUndo([{ id: "m1", roles: [] }]);
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          change: { kind: "restore_from_trash", toInbox: false },
        }),
      );
      expect(mail.client.submitMetadata).not.toHaveBeenCalled();
    });

    it("returns only the inbox mails of a conversation, and never own mails", async () => {
      await deleteAndUndo([
        { id: "m1", roles: ["inbox"] },
        { id: "m2", roles: [] },
        { id: "m3", roles: ["inbox", "sent"] },
        { id: "m4", roles: ["draft"] },
        { id: "m5", roles: ["inbox"] },
      ]);
      expect(mail.client.submitMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          targets: [
            { accountId: "account", messageId: "m1" },
            { accountId: "account", messageId: "m5" },
          ],
        }),
      );
    });

    it("puts the conversation back in the inbox when its messages can't be read", async () => {
      await deleteAndUndo(null);
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({ change: { kind: "restore_from_trash" } }),
      );
      expect(mail.client.submitMetadata).not.toHaveBeenCalled();
    });
  });

  describe("one Delete, one Undo", () => {
    const threads = [
      createThread(["INBOX"], "one"),
      createThread(["INBOX"], "two"),
    ];

    function lookups(
      byThread: Record<string, ReturnType<typeof conversationHandle>>,
    ) {
      mail.client.observeConversation.mockImplementation(
        (key: { conversationId: string }) => byThread[key.conversationId],
      );
    }

    it("cancels once and then restores each conversation by what is known of it", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      lookups({
        one: conversationHandle([{ id: "m1", roles: ["inbox"] }]),
        two: conversationHandle(null),
      });
      const { result } = renderActions({ threads });
      await act(() => result.current.trash(["one", "two"]));
      expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
      mail.client.submitConversations.mockClear();
      await act(() => result.current.undo());
      expect(mail.client.cancelOperation).toHaveBeenCalledTimes(1);
      const changes = mail.client.submitConversations.mock.calls.map(
        ([command]) => [command.change, command.conversations],
      );
      expect(changes).toHaveLength(2);
      expect(changes).toEqual(
        expect.arrayContaining([
          [
            { kind: "restore_from_trash", toInbox: false },
            [{ accountId: "account", conversationId: "one" }],
          ],
          [
            { kind: "restore_from_trash" },
            [{ accountId: "account", conversationId: "two" }],
          ],
        ]),
      );
      expect(mail.client.submitMetadata).toHaveBeenCalledTimes(1);
      expect(mail.client.submitMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          change: { kind: "unarchive" },
          targets: [{ accountId: "account", messageId: "m1" }],
        }),
      );
    });

    it("brings back nothing when the cancel stopped the command", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "cancelled" });
      lookups({
        one: conversationHandle([{ id: "m1", roles: ["inbox"] }]),
        two: conversationHandle(null),
      });
      const onRestore = vi.fn();
      const { result } = renderActions({ onRestore, threads });
      await act(() => result.current.trash(["one", "two"]));
      mail.client.submitConversations.mockClear();
      await act(() => result.current.undo());
      expect(mail.client.cancelOperation).toHaveBeenCalledTimes(1);
      expect(mail.client.submitConversations).not.toHaveBeenCalled();
      expect(mail.client.submitMetadata).not.toHaveBeenCalled();
      expect(onRestore).toHaveBeenCalledWith([
        expect.objectContaining({ key: "one" }),
        expect.objectContaining({ key: "two" }),
      ]);
    });
  });

  describe("Delete is at once", () => {
    it("removes the row and offers Undo while the lookup is still loading", async () => {
      mail.client.observeConversation.mockImplementation(() => loadingHandle());
      const onRemoved = vi.fn();
      const { result } = renderActions({ onRemoved });
      await act(() => result.current.trash(["thread"]));
      expect(onRemoved).toHaveBeenCalledWith(["thread"]);
      expect(toasts.toastUndo).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Deleted" }),
      );
    });

    it("reads the store before the command goes out", async () => {
      mail.client.getDiagnostics.mockReturnValue(new Promise(() => {}));
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle([{ id: "m1", roles: ["inbox"] }]),
      );
      const { result } = renderActions();
      act(() => {
        result.current.trash(["thread"]);
      });
      await vi.waitFor(() =>
        expect(mail.client.observeConversation).toHaveBeenCalledTimes(1),
      );
      expect(mail.client.submitConversations).not.toHaveBeenCalled();
    });

    describe("Undo waits for the lookup at most a second", () => {
      beforeEach(() => {
        vi.useFakeTimers();
        mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it("uses the answer when it comes in time", async () => {
        const handle = loadingHandle();
        mail.client.observeConversation.mockImplementation(() => handle);
        const { result } = renderActions();
        await act(() => result.current.trash(["thread"]));
        mail.client.submitConversations.mockClear();
        let undone: Promise<string[]> = Promise.resolve([]);
        act(() => {
          undone = result.current.undo();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(300);
          handle.answer([{ id: "m1", roles: ["inbox"] }]);
          await undone;
        });
        expect(mail.client.submitConversations).toHaveBeenCalledWith(
          expect.objectContaining({
            change: { kind: "restore_from_trash", toInbox: false },
          }),
        );
        expect(mail.client.submitMetadata).toHaveBeenCalledWith(
          expect.objectContaining({ change: { kind: "unarchive" } }),
        );
      });

      it("brings the mails back to the inbox when the lookup is late", async () => {
        mail.client.observeConversation.mockImplementation(() =>
          loadingHandle(),
        );
        const { result } = renderActions();
        await act(() => result.current.trash(["thread"]));
        mail.client.submitConversations.mockClear();
        let undone: Promise<string[]> = Promise.resolve([]);
        act(() => {
          undone = result.current.undo();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(999);
        });
        expect(mail.client.submitConversations).not.toHaveBeenCalled();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
          await undone;
        });
        expect(mail.client.submitConversations).toHaveBeenCalledWith(
          expect.objectContaining({ change: { kind: "restore_from_trash" } }),
        );
        expect(notifications.success).toHaveBeenCalledWith(
          "Brought back to the inbox",
        );
      });
    });
  });

  describe("when nobody knows what was in the inbox", () => {
    it("says the mails were brought back to the inbox", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle(null),
      );
      const { result } = renderActions();
      await act(() => result.current.trash(["thread"]));
      await act(() => result.current.undo());
      expect(notifications.success).toHaveBeenCalledWith(
        "Brought back to the inbox",
      );
    });

    it("treats a lookup that already saw the delete as unknown", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle([{ id: "m1", roles: ["trash"] }]),
      );
      const { result } = renderActions();
      await act(() => result.current.trash(["thread"]));
      mail.client.submitConversations.mockClear();
      await act(() => result.current.undo());
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({ change: { kind: "restore_from_trash" } }),
      );
    });

    it("says it is partly done after the second step failed, and tries once more", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle([{ id: "m1", roles: ["inbox"] }]),
      );
      const { result } = renderActions();
      await act(() => result.current.trash(["thread"]));
      mail.client.submitMetadata.mockRejectedValueOnce(new Error("offline"));
      await act(() => result.current.undo());
      expect(mail.client.submitMetadata).toHaveBeenCalledTimes(2);
      expect(notifications.error).toHaveBeenCalledWith(
        "Partly restored. Trying once more.",
      );
      expect(notifications.success).toHaveBeenCalledWith("Restored");
    });

    it("keeps saying so when the second try fails too", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle([{ id: "m1", roles: ["inbox"] }]),
      );
      const { result } = renderActions();
      await act(() => result.current.trash(["thread"]));
      mail.client.submitMetadata.mockRejectedValue(new Error("offline"));
      await act(() => result.current.undo());
      expect(mail.client.submitMetadata).toHaveBeenCalledTimes(2);
      expect(notifications.error).toHaveBeenLastCalledWith(
        "Partly restored. Some mails are not back in their place.",
      );
      expect(notifications.success.mock.calls).toEqual([]);
    });
  });

  describe("long conversations", () => {
    it("reads every page of a conversation of more than 200 mails", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(
        (_key: unknown, page: { after: string | null }) =>
          page.after
            ? conversationHandle([{ id: "m201", roles: ["inbox"] }])
            : conversationHandle([{ id: "m1", roles: ["inbox"] }], {
                nextPage: "page-2",
              }),
      );
      const { result } = renderActions();
      await act(() => result.current.trash(["thread"]));
      await act(() => result.current.undo());
      expect(mail.client.submitMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          change: { kind: "unarchive" },
          targets: [
            { accountId: "account", messageId: "m1" },
            { accountId: "account", messageId: "m201" },
          ],
        }),
      );
    });
  });

  describe("a lookup that can't be trusted", () => {
    async function deleteAndUndo(
      observe: (key: unknown, page: { after: string | null }) => unknown,
    ) {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(observe);
      const { result } = renderActions();
      await act(() => result.current.trash(["thread"]));
      mail.client.submitConversations.mockClear();
      await act(() => result.current.undo());
    }

    it("asks for pages the desktop engine accepts", async () => {
      await deleteAndUndo(() => conversationHandle(null));
      for (const [, page] of mail.client.observeConversation.mock.calls) {
        expect(page.pageSize).toBeLessThanOrEqual(100);
      }
    });

    describe("when a later page already shows the delete", () => {
      const first = Array.from({ length: 100 }, (_, i) => ({
        id: `m${i + 1}`,
        roles: ["inbox"],
      }));
      const second = Array.from({ length: 100 }, (_, i) => ({
        id: `m${i + 101}`,
        roles: ["trash"],
      }));
      const third = Array.from({ length: 50 }, (_, i) => ({
        id: `m${i + 201}`,
        roles: ["inbox"],
      }));
      const longConversation = (
        _key: unknown,
        page: { after: string | null },
      ) => {
        if (page.after === "page-3") return conversationHandle(third);
        if (page.after) {
          return conversationHandle(second, { nextPage: "page-3" });
        }
        return conversationHandle(first, { nextPage: "page-2" });
      };
      const unarchived = () =>
        mail.client.submitMetadata.mock.calls
          .map(([command]) => command)
          .find((command) => command.change.kind === "unarchive")?.targets;

      it("keeps the places read before Delete and brings the other mails to the inbox", async () => {
        await deleteAndUndo(longConversation);
        expect(mail.client.submitConversations).toHaveBeenCalledWith(
          expect.objectContaining({
            change: { kind: "restore_from_trash", toInbox: false },
          }),
        );
        expect(unarchived()).toHaveLength(250);
      });

      it("on Outlook leaves those mails in Deleted Items and says so", async () => {
        mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
        mail.client.observeConversation.mockImplementation(longConversation);
        const { result } = renderActions({ provider: "microsoft" });
        await act(() => result.current.trash(["thread"]));
        await act(() => result.current.undo());
        expect(unarchived()).toHaveLength(150);
        expect(notifications.success).toHaveBeenCalledWith(
          "Restored. Mails whose folder isn't known stayed in Deleted Items.",
        );
      });
    });

    it("never leaves a rejected lookup unhandled", async () => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
        mail.client.observeConversation.mockImplementation(
          (_key: unknown, page: { after: string | null }) => {
            if (page.after) throw new Error("store closed");
            return conversationHandle([{ id: "m1", roles: ["inbox"] }], {
              nextPage: "page-2",
            });
          },
        );
        const { result } = renderActions();
        await act(() => result.current.trash(["thread"]));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    it("brings the mails back to the inbox when the store has none of them", async () => {
      await deleteAndUndo(() => conversationHandle([]));
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({ change: { kind: "restore_from_trash" } }),
      );
    });
  });

  describe("leaving the page before Undo", () => {
    it("still undoes from the toast after the page is gone", async () => {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle([{ id: "m1", roles: ["inbox"] }]),
      );
      const { result, unmount } = renderActions();
      await act(() => result.current.trash(["thread"]));
      const [{ onUndo }] = toasts.toastUndo.mock.calls[0];
      unmount();
      mail.client.submitConversations.mockClear();
      await act(async () => {
        onUndo();
        await vi.waitFor(() =>
          expect(mail.client.submitMetadata).toHaveBeenCalled(),
        );
      });
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          change: { kind: "restore_from_trash", toInbox: false },
        }),
      );
    });
  });

  describe("Microsoft: each mail returns to its folder", () => {
    async function deleteAndUndo(messages: HandleMessage[]) {
      mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
      mail.client.observeConversation.mockImplementation(() =>
        conversationHandle(messages),
      );
      const { result } = renderActions({ provider: "microsoft" });
      await act(() => result.current.trash(["thread"]));
      mail.client.submitConversations.mockClear();
      await act(() => result.current.undo());
    }

    it("puts a mail of another folder back there and the inbox mails in the inbox", async () => {
      await deleteAndUndo([
        { id: "m1", roles: ["inbox"], folderId: "inbox-id" },
        { id: "m2", roles: [], folderId: "folder-a" },
        { id: "m3", roles: [], folderId: "folder-b" },
        { id: "m4", roles: ["sent"] },
        { id: "m5", roles: [], folderId: "folder-a" },
      ]);
      expect(mail.client.submitConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          change: { kind: "restore_from_trash", toInbox: false },
        }),
      );
      const metadata = mail.client.submitMetadata.mock.calls.map(
        ([command]) => [command.change, command.targets],
      );
      expect(metadata).toEqual([
        [{ kind: "unarchive" }, [{ accountId: "account", messageId: "m1" }]],
        [
          { kind: "restore_from_trash", folderId: "folder-a" },
          [
            { accountId: "account", messageId: "m2" },
            { accountId: "account", messageId: "m5" },
          ],
        ],
        [
          { kind: "restore_from_trash", folderId: "folder-b" },
          [{ accountId: "account", messageId: "m3" }],
        ],
      ]);
    });

    it("puts a sent mail back in its folder, as the provider may not know it as sent", async () => {
      await deleteAndUndo([
        { id: "m1", roles: ["sent"], folderId: "sent-id" },
        { id: "m2", roles: ["draft"], folderId: "drafts-id" },
      ]);
      expect(
        mail.client.submitMetadata.mock.calls.map(([c]) => c.change),
      ).toEqual([
        { kind: "restore_from_trash", folderId: "sent-id" },
        { kind: "restore_from_trash", folderId: "drafts-id" },
      ]);
      expect(notifications.success).toHaveBeenCalledWith("Restored");
    });

    it("says that a mail of unknown folder stayed in Deleted Items", async () => {
      await deleteAndUndo([{ id: "m1", roles: [], folderId: null }]);
      expect(notifications.success).toHaveBeenCalledWith(
        "Restored. Mails whose folder isn't known stayed in Deleted Items.",
      );
    });
  });

  it("puts a spam thread back into the inbox and undoes it by marking spam again", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const { result } = renderActions({ threads: [createThread(["SPAM"])] });
    await act(() => result.current.putBack(["thread"], "spam"));
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "set_spam", spam: false } }),
    );
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({ change: { kind: "set_spam", spam: true } }),
    );
  });

  it("tells which conversations left the view, so a list read from the server can drop them", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const onRemoved = vi.fn();
    const onRestore = vi.fn();
    const { result } = renderActions({
      onRemoved,
      onRestore,
      threads: [createThread(["TRASH"])],
    });
    await act(() => result.current.putBack(["thread"], "trash"));
    expect(onRemoved).toHaveBeenCalledWith(["thread"]);
    await act(() => result.current.undo());
    expect(onRestore).toHaveBeenCalledOnce();
  });

  it("tells that a conversation marked as spam left the view", async () => {
    const onRemoved = vi.fn();
    const { result } = renderActions({ onRemoved });
    await act(() => result.current.markSpam(["thread"]));
    expect(onRemoved).toHaveBeenCalledWith(["thread"]);
  });

  it("does not archive a missing row", async () => {
    const { result } = renderActions({ threads: [] });
    await act(() => result.current.archive(["missing-thread"]));
    expect(mail.client.submitConversations).not.toHaveBeenCalled();
    expect(notifications.error).toHaveBeenCalledWith(
      "Couldn't queue archiving",
    );
  });

  it("explains a full command queue instead of a generic archive failure", async () => {
    mail.client.submitConversations.mockResolvedValue({
      status: "rejected",
      code: "queue_full",
    });
    const { result } = renderActions();
    await act(() => result.current.archive(["thread"]));
    expect(notifications.error).toHaveBeenCalledWith(
      admissionRejectionCopy("queue_full"),
    );
  });

  it("reports the restored thread when undo comes from the toast", async () => {
    const onRestore = vi.fn();
    const { result } = renderActions({ onRestore });
    await act(() => result.current.archive(["thread"]));
    const [{ onUndo }] = toasts.toastUndo.mock.calls[0];
    await act(async () => {
      onUndo();
      await vi.waitFor(() => expect(onRestore).toHaveBeenCalled());
    });
    expect(onRestore).toHaveBeenCalledWith([
      expect.objectContaining({
        emailAccountId: "account",
        key: "thread",
        threadId: "thread",
      }),
    ]);
  });

  it("cancels an in-flight archive on undo", async () => {
    const { result } = renderActions();
    await act(() => result.current.archive(["thread"]));
    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).toHaveBeenCalledWith({
      accountId: "account",
      operationId: expect.any(String),
    });
  });

  it("undoes an archive that is still being queued when undo is pressed", async () => {
    let admit = (_admission: { status: "queued" }) => {};
    mail.client.submitConversations.mockReturnValueOnce(
      new Promise((resolve) => {
        admit = resolve;
      }),
    );
    const { result } = renderActions();
    let restored: string[] = [];
    await act(async () => {
      const archived = result.current.archive(["thread"]);
      const undone = result.current
        .waitForPendingUndoable()
        .then(() => result.current.undo());
      await vi.waitFor(() =>
        expect(mail.client.submitConversations).toHaveBeenCalled(),
      );
      admit({ status: "queued" });
      await archived;
      restored = await undone;
    });
    expect(mail.client.cancelOperation).toHaveBeenCalledWith({
      accountId: "account",
      operationId: expect.any(String),
    });
    expect(restored).toEqual(["thread"]);
  });

  it("labels a selection as one command and undoes it by removing the label", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const threads = [
      createThread(["INBOX"], "one"),
      createThread(["INBOX"], "two"),
    ];
    const { result } = renderActions({ threads });
    let labeled: string[] = [];
    await act(async () => {
      labeled = await result.current.applyLabel(["one", "two"], "label-1");
    });
    expect(labeled).toEqual(["one", "two"]);
    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: {
          kind: "set_membership",
          membership: "label",
          id: "label-1",
          present: true,
        },
      }),
    );
    expect(toasts.toastUndo).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Label applied to 2 conversations",
      }),
    );

    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: false,
      },
    ]);
  });

  it("moves with a label and an archive, and undo reverses both", async () => {
    const { result } = renderActions();
    await act(() =>
      result.current.applyLabel(["thread"], "label-1", { archive: true }),
    );
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: true,
      },
      { kind: "archive" },
    ]);
    expect(toasts.toastUndo).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Moved" }),
    );

    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    mail.client.submitConversations.mockClear();
    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).toHaveBeenCalledTimes(2);
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      { kind: "unarchive" },
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: false,
      },
    ]);
  });

  it("keeps a label the thread already had when the label is undone", async () => {
    mail.client.cancelOperation.mockResolvedValue({ status: "too_late" });
    const onRestore = vi.fn();
    const threads = [
      createThread(["INBOX", "label-1"], "had"),
      createThread(["INBOX"], "new"),
    ];
    const { result } = renderActions({ onRestore, threads });
    await act(() => result.current.applyLabel(["had", "new"], "label-1"));
    mail.client.submitConversations.mockClear();

    await act(() => result.current.undo());

    expect(mail.client.submitConversations).toHaveBeenCalledTimes(1);
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        conversations: [{ accountId: "account", conversationId: "new" }],
      }),
    );
    // Labeling never took the threads out of view, so the reader stays put.
    expect(onRestore).not.toHaveBeenCalled();
  });

  it("puts the label back off a thread whose move couldn't archive it", async () => {
    mail.client.submitConversations
      .mockResolvedValueOnce({ status: "queued" })
      .mockResolvedValueOnce({ status: "rejected", code: "queue_full" });
    const { result } = renderActions();
    let moved: string[] = [];
    await act(async () => {
      moved = await result.current.applyLabel(["thread"], "label-1", {
        archive: true,
      });
    });

    expect(moved).toEqual([]);
    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: true,
      },
      { kind: "archive" },
      {
        kind: "set_membership",
        membership: "label",
        id: "label-1",
        present: false,
      },
    ]);
    // The label command may hold other threads, so it isn't cancelled.
    expect(mail.client.cancelOperation).not.toHaveBeenCalled();
    expect(toasts.toastUndo).not.toHaveBeenCalled();
  });

  it("doesn't let an archive still being queued become undoable after a later folder move", async () => {
    let admitArchive = (_admission: { status: "queued" }) => {};
    mail.client.submitConversations.mockReturnValueOnce(
      new Promise((resolve) => {
        admitArchive = resolve;
      }),
    );
    const { result } = renderActions();
    await act(async () => {
      const archived = result.current.archive(["thread"]);
      const moved = result.current.moveToFolder(["thread"], "folder-1");
      await vi.waitFor(() =>
        expect(mail.client.submitConversations).toHaveBeenCalledTimes(1),
      );
      admitArchive({ status: "queued" });
      await Promise.all([archived, moved]);
    });

    expect(
      mail.client.submitConversations.mock.calls.map(([call]) => call.change),
    ).toEqual([{ kind: "archive" }, { kind: "move", folderId: "folder-1" }]);
    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).not.toHaveBeenCalled();
  });

  it("moves into a folder without offering an undo it can't honour", async () => {
    const { result } = renderActions();
    await act(() => result.current.moveToFolder(["thread"], "folder-1"));
    expect(mail.client.submitConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        change: { kind: "move", folderId: "folder-1" },
      }),
    );
    expect(toasts.toastUndo).not.toHaveBeenCalled();
    expect(toasts.releaseLatestToastUndo).toHaveBeenCalled();
    expect(notifications.success).toHaveBeenCalledWith("Moved");

    await act(() => result.current.undo());
    expect(mail.client.cancelOperation).not.toHaveBeenCalled();
  });
});

type HandleMessage = {
  id: string;
  roles: string[];
  folderId?: string | null;
  pending?: string[];
};

function conversationHandle(
  messages: HandleMessage[] | null,
  { nextPage = null }: { nextPage?: string | null } = {},
) {
  const snapshot = messages
    ? {
        status: "ready",
        data: {
          nextPage,
          messages: messages.map(({ id, roles, folderId = null, pending }) => ({
            key: { accountId: "account", messageId: id },
            metadata: { roles, folderId },
            pendingOperationIds: pending ?? [],
          })),
        },
      }
    : { status: "unavailable", data: null };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    close: vi.fn(),
  };
}

/** A lookup that has not answered; `answer` settles it later. */
function loadingHandle() {
  let current: ReturnType<typeof conversationHandle> | null = null;
  const listeners = new Set<() => void>();
  const loading = { status: "loading", data: null };
  return {
    getSnapshot: () => (current ? current.getSnapshot() : loading),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: vi.fn(),
    answer(messages: HandleMessage[]) {
      current = conversationHandle(messages);
      for (const listener of listeners) listener();
    },
  };
}

function renderActions({
  onRemoved,
  onRestore,
  provider = "google",
  threads = [createThread(["INBOX", "UNREAD"])],
}: {
  provider?: string;
  onRemoved?: (keys: string[]) => void;
  onRestore?: (targets: ThreadActionTarget[]) => void;
  threads?: ListThread[];
} = {}) {
  return renderHook(() =>
    useThreadActions({
      emailAccountId: "account",
      onRemoved,
      onRestore,
      provider,
      threads,
    }),
  );
}

function createThread(labelIds: string[], id = "thread"): ListThread {
  return {
    id,
    messageIds: [`${id}-message`],
    snippet: "snippet",
    plan: undefined,
    plans: [],
    messages: [
      {
        id: `${id}-message`,
        threadId: id,
        snippet: "snippet",
        subject: "Subject",
        date: "0",
        internalDate: "0",
        labelIds,
        headers: { subject: "Subject" },
      },
    ],
  };
}
