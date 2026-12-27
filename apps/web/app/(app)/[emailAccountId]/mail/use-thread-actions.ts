"use client";

import type { I18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useRef } from "react";
import groupBy from "lodash/groupBy";
import { toast } from "sonner";
import { releaseLatestToastUndo, toastUndo } from "@/components/Toast";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import { randomUuid } from "@/utils/uuid";
import {
  getListThreadEmailAccountId,
  getListThreadKey,
  getListThreadMessageIds,
  type ListThread,
} from "./types";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import type { MetadataChange } from "@inboxzero/mail-core/commands";
import { submitConversationChanges } from "@/utils/mail-engine/submit-conversations";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";
import { formatDayAtTime } from "@/utils/date";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import {
  lookUpPlacement,
  type Placement,
  settlePlacement,
} from "./trash-placement";

/** Engine changes queued in order; an action is undoable when every step has a compensation. */
type UndoableAction = {
  steps: Array<{
    change: MetadataChange;
    compensation?: MetadataChange;
    /** Undo also gives the inbox back to the messages that held it, once the compensation has run. */
    restoresInbox?: boolean;
    /** Leaves out threads the change didn't alter, such as a label they already had. */
    compensates?: (target: ThreadActionTarget) => boolean;
  }>;
  done: (i18n: I18n, count: number) => string;
  /** Called with `failedCount === total` when nothing could be queued. */
  queueFailed: (i18n: I18n, failedCount: number, total: number) => string;
  /** Undo brings the threads back into view, so the reader can return to them. */
  removesFromView: boolean;
};

type ThreadSnapshot = {
  emailAccountId: string;
  key: string;
  /**
   * Where the received messages sat when Delete was pressed. Still being read
   * when it is a promise; null when it could not be read, so Undo then brings
   * the received messages to the inbox.
   */
  placement?: Placement | null | Promise<Placement | null>;
  /** Labels any of the thread's loaded messages carries. */
  labelIds: string[];
  messageIds: string[];
  mutationId: string;
  threadId: string;
};

type GroupOutcome = {
  failed: ThreadSnapshot[];
  /** Left the trash but a second step could not be completed. */
  partial: ThreadSnapshot[];
  /** Brought back without knowing where the mails were. */
  brought: ThreadSnapshot[];
  /** Left in Deleted Items for want of a known folder. */
  stayed: ThreadSnapshot[];
};

export type ThreadActionTarget = Omit<ThreadSnapshot, "mutationId">;

type UndoStep = {
  compensation: MetadataChange;
  restoresInbox?: boolean;
  snapshots: ThreadSnapshot[];
};

type UndoableBatch = {
  removesFromView: boolean;
  steps: UndoStep[];
  targets: ThreadActionTarget[];
  undone: boolean;
};

export function useThreadActions({
  emailAccountId,
  onRemoved,
  onRestore,
  provider,
  readerTarget,
  threads,
}: {
  emailAccountId: string;
  provider: string;
  /** Conversations an action took out of the view, for lists the engine doesn't hold. */
  onRemoved?: (threadKeys: string[]) => void;
  onRestore?: (targets: ThreadActionTarget[]) => void;
  readerTarget?: ThreadActionTarget;
  threads: ListThread[];
}) {
  const lastAction = useRef<UndoableBatch | null>(null);
  const pendingUndoable = useRef<Promise<unknown>>(Promise.resolve());
  const retainedEmailAccountId = useRef(emailAccountId);
  const listTargetsByKey = useRef(new Map<string, ThreadActionTarget>());
  const activeReaderTarget = useRef<ThreadActionTarget | undefined>(undefined);
  const client = useOptionalMailClient();
  const { i18n } = useLingui();
  useEffect(() => {
    if (retainedEmailAccountId.current !== emailAccountId) {
      retainedEmailAccountId.current = emailAccountId;
      listTargetsByKey.current.clear();
      lastAction.current = null;
    }
    activeReaderTarget.current = readerTarget?.messageIds.length
      ? readerTarget
      : undefined;
    for (const thread of threads) {
      const messageIds = [...new Set(getListThreadMessageIds(thread))];
      if (!messageIds.length) continue;
      const key = getListThreadKey(thread);
      listTargetsByKey.current.set(key, {
        emailAccountId: getListThreadEmailAccountId(thread, emailAccountId),
        key,
        labelIds: [
          ...new Set(
            thread.messages.flatMap((message) => message.labelIds ?? []),
          ),
        ],
        messageIds,
        threadId: thread.id,
      });
    }
  }, [emailAccountId, readerTarget, threads]);

  const resolveTargets = useCallback(
    (threadKeys: string[]) =>
      threadKeys
        .map((key) => {
          const listTarget = listTargetsByKey.current.get(key);
          if (listTarget) return listTarget;
          return activeReaderTarget.current?.key === key
            ? activeReaderTarget.current
            : undefined;
        })
        .filter((target): target is ThreadActionTarget => Boolean(target)),
    [],
  );

  const enqueueTargets = useCallback(
    async (
      targets: ReturnType<typeof resolveTargets>,
      change: MetadataChange,
    ) => {
      const snapshots: ThreadSnapshot[] = [];
      const rejectionCodes: string[] = [];
      if (!targets.length || !client) return { snapshots, rejectionCodes };
      for (const [accountId, accountTargets] of Object.entries(
        groupBy(targets, (target) => target.emailAccountId),
      )) {
        const result = await submitConversationChanges({
          accountId,
          change,
          client,
          conversationIds: accountTargets.map((target) => target.threadId),
        });
        rejectionCodes.push(...result.rejectionCodes);
        const commandIds = new Map(
          result.accepted.map((item) => [item.conversationId, item.commandId]),
        );
        for (const target of accountTargets) {
          const mutationId = commandIds.get(target.threadId);
          if (mutationId) snapshots.push({ ...target, mutationId });
        }
      }
      return { snapshots, rejectionCodes };
    },
    [client],
  );

  /**
   * One group is one command: it is cancelled once, and what the cancel didn't
   * stop is put back, each conversation by what is known of it.
   */
  const revertGroup = useCallback(
    async (
      step: UndoStep,
      snapshots: ThreadSnapshot[],
      cancelPending: boolean,
    ): Promise<GroupOutcome> => {
      const outcome: GroupOutcome = {
        failed: [],
        partial: [],
        brought: [],
        stayed: [],
      };
      if (!client) {
        outcome.failed.push(...snapshots);
        return outcome;
      }
      const { emailAccountId: accountId, mutationId } = snapshots[0];
      const submit = async (
        change: MetadataChange,
        conversations: ThreadSnapshot[],
      ) => {
        const diagnostics = await client.getDiagnostics(accountId);
        const admission = await client.submitConversations({
          accountId,
          commandId: randomUuid(),
          conversations: conversations.map((snapshot) => ({
            accountId,
            conversationId: snapshot.threadId,
          })),
          change,
          observedRevision: diagnostics.revision,
        });
        if (admission.status === "rejected") throw new Error(admission.code);
      };
      const submitMessages = async (
        change: MetadataChange,
        messageIds: string[],
      ) => {
        const admission = await client.submitMetadata({
          accountId,
          commandId: randomUuid(),
          targets: messageIds.map((messageId) => ({ accountId, messageId })),
          change,
        });
        if (admission.status === "rejected") throw new Error(admission.code);
      };

      try {
        if (cancelPending) {
          const cancelled = await client.cancelOperation({
            accountId,
            operationId: mutationId,
          });
          if (cancelled.status === "cancelled") return outcome;
        }
        const placed = await Promise.all(
          snapshots.map(async (snapshot) => ({
            snapshot,
            placement: step.restoresInbox
              ? await settlePlacement(snapshot.placement, PLACEMENT_WAIT_MS)
              : null,
          })),
        );
        const known = placed.filter(({ placement }) => placement);
        const unknown = placed.filter(({ placement }) => !placement);

        if (unknown.length) {
          const unknownSnapshots = unknown.map(({ snapshot }) => snapshot);
          try {
            await submit(step.compensation, unknownSnapshots);
            if (step.restoresInbox) outcome.brought.push(...unknownSnapshots);
          } catch {
            outcome.failed.push(...unknownSnapshots);
          }
        }
        if (!known.length) return outcome;

        const knownSnapshots = known.map(({ snapshot }) => snapshot);
        try {
          await submit(
            { kind: "restore_from_trash", toInbox: false },
            knownSnapshots,
          );
        } catch {
          outcome.failed.push(...knownSnapshots);
          return outcome;
        }
        // Outlook leaves a mail of unknown place in Deleted Items and says so;
        // elsewhere it comes back to the inbox.
        const inboxMessageIds = known.flatMap(({ placement }) => [
          ...(placement?.inboxMessageIds ?? []),
          ...(isMicrosoftProvider(provider)
            ? []
            : (placement?.unknownMessageIds ?? [])),
        ]);
        const folders = new Map<string, string[]>();
        for (const { placement } of known) {
          for (const { folderId, messageIds } of placement?.folders ?? []) {
            folders.set(folderId, [
              ...(folders.get(folderId) ?? []),
              ...messageIds,
            ]);
          }
        }
        const secondSteps: Array<() => Promise<void>> = [];
        if (inboxMessageIds.length) {
          secondSteps.push(() =>
            submitMessages({ kind: "unarchive" }, inboxMessageIds),
          );
        }
        for (const [folderId, messageIds] of folders) {
          secondSteps.push(() =>
            submitMessages(
              { kind: "restore_from_trash", folderId },
              messageIds,
            ),
          );
        }
        let partlyDone = false;
        for (const secondStep of secondSteps) {
          try {
            await secondStep();
          } catch {
            toast.error(t(i18n)`Partly restored. Trying once more.`);
            try {
              await secondStep();
            } catch {
              partlyDone = true;
            }
          }
        }
        if (partlyDone) outcome.partial.push(...knownSnapshots);
        if (isMicrosoftProvider(provider)) {
          outcome.stayed.push(
            ...known
              .filter(({ placement }) => placement?.unplacedCount)
              .map(({ snapshot }) => snapshot),
          );
        }
      } catch {
        // The cancel or the lookup failed before anything was restored.
        const handled = new Set([
          ...outcome.failed,
          ...outcome.brought,
          ...outcome.partial,
        ]);
        outcome.failed.push(
          ...snapshots.filter((snapshot) => !handled.has(snapshot)),
        );
      }
      return outcome;
    },
    [client, i18n, provider],
  );

  const revertSteps = useCallback(
    async (
      steps: UndoStep[],
      // Cancelling drops a whole command, so a partial revert must not.
      { cancelPending }: { cancelPending: boolean },
    ) => {
      const result = {
        failedKeys: new Set<string>(),
        partialKeys: new Set<string>(),
        broughtKeys: new Set<string>(),
        stayedKeys: new Set<string>(),
      };
      // Later steps were queued against the result of earlier ones, so they
      // are reversed first.
      for (const step of [...steps].reverse()) {
        const groups = Object.values(
          groupBy(step.snapshots, (snapshot) => snapshot.mutationId),
        );
        const outcomes = await Promise.all(
          groups.map((snapshots) =>
            revertGroup(step, snapshots, cancelPending),
          ),
        );
        for (const outcome of outcomes) {
          for (const { key } of outcome.failed) result.failedKeys.add(key);
          for (const { key } of outcome.partial) result.partialKeys.add(key);
          for (const { key } of outcome.brought) result.broughtKeys.add(key);
          for (const { key } of outcome.stayed) result.stayedKeys.add(key);
        }
      }
      return result;
    },
    [revertGroup],
  );

  const undoBatch = useCallback(
    async (batch: UndoableBatch) => {
      if (batch.undone || !client) return [];
      batch.undone = true;
      if (lastAction.current === batch) lastAction.current = null;

      const { failedKeys, partialKeys, broughtKeys, stayedKeys } =
        await revertSteps(batch.steps, { cancelPending: true });
      const restored = batch.targets.filter(
        (target) => !failedKeys.has(target.key),
      );
      const total = batch.targets.length;
      const failedCount = total - restored.length;

      const restoredFully = restored.filter(
        (target) => !partialKeys.has(target.key),
      );
      if (restored.length) {
        const restoredKeys = restored.map((target) => target.key);
        const unknownPlace = restoredKeys.some((key) => broughtKeys.has(key));
        const stayed = restoredKeys.some((key) => stayedKeys.has(key));
        if (restoredFully.length) {
          toast.success(
            unknownPlace
              ? t(i18n)`Brought back to the inbox`
              : stayed
                ? t(
                    i18n,
                  )`Restored. Mails whose folder isn't known stayed in Deleted Items.`
                : t(i18n)`${plural(restoredFully.length, {
                    one: "Restored",
                    other: "Restored # conversations",
                  })}`,
          );
        }
        if (batch.removesFromView) onRestore?.(restored);
      }
      if (partialKeys.size) {
        toast.error(
          t(i18n)`Partly restored. Some mails are not back in their place.`,
        );
      }
      if (failedCount) {
        toast.error(
          failedCount === batch.targets.length
            ? t(i18n)`Couldn't restore`
            : t(i18n)`${plural(failedCount, {
                one: `Couldn't restore # of ${total}`,
                other: `Couldn't restore # of ${total}`,
              })}`,
        );
      }
      if (!restored.length) {
        batch.undone = false;
        lastAction.current = batch;
      }
      return restored.map((target) => target.key);
    },
    [client, i18n, onRestore, revertSteps],
  );

  const undo = useCallback(async () => {
    const batch = lastAction.current;
    return batch ? undoBatch(batch) : [];
  }, [undoBatch]);

  const admitUndoable = useCallback(
    async (action: UndoableAction, threadKeys: string[]) => {
      let queued = resolveTargets(threadKeys);
      // The store is read now; what it can't answer at once is read beside the
      // delete, and Undo waits for it only briefly.
      if (client && action.steps.some((step) => step.restoresInbox)) {
        queued = queued.map((target) => ({
          ...target,
          placement: lookUpPlacement(client, target),
        }));
      }
      const steps: UndoStep[] = [];
      const rejectionCodes: string[] = [];
      for (const step of action.steps) {
        if (!queued.length) break;
        const result = await enqueueTargets(queued, step.change).catch(() => ({
          snapshots: [] as ThreadSnapshot[],
          rejectionCodes: [] as string[],
        }));
        rejectionCodes.push(...result.rejectionCodes);
        if (step.compensation) {
          steps.push({
            compensation: step.compensation,
            restoresInbox: step.restoresInbox,
            snapshots: result.snapshots.filter(
              (snapshot) => step.compensates?.(snapshot) ?? true,
            ),
          });
        }
        const queuedKeys = new Set(result.snapshots.map(({ key }) => key));
        queued = queued.filter((target) => queuedKeys.has(target.key));
      }
      // A conversation changes fully or not at all: one that took only some
      // steps has them put back now.
      const queuedKeys = new Set(queued.map(({ key }) => key));
      const partial = steps
        .map((step) => ({
          ...step,
          snapshots: step.snapshots.filter(({ key }) => !queuedKeys.has(key)),
        }))
        .filter((step) => step.snapshots.length);
      if (partial.length) {
        const { failedKeys: unreverted } = await revertSteps(partial, {
          cancelPending: false,
        });
        if (unreverted.size) {
          toast.error(
            t(i18n)`Couldn't fully reverse ${plural(unreverted.size, {
              one: "# conversation",
              other: "# conversations",
            })} that only partly changed. Check them and try again.`,
          );
        }
      }

      if (!queued.length) {
        if (threadKeys.length) {
          toast.error(
            enqueueFailureCopy(
              action.queueFailed(i18n, threadKeys.length, threadKeys.length),
              rejectionCodes,
            ),
          );
        }
        return [];
      }

      if (action.steps.every((step) => step.compensation)) {
        const batch: UndoableBatch = {
          removesFromView: action.removesFromView,
          steps: steps.map((step) => ({
            ...step,
            snapshots: step.snapshots.filter(({ key }) => queuedKeys.has(key)),
          })),
          targets: queued,
          undone: false,
        };
        lastAction.current = batch;
        toastUndo({
          message: action.done(i18n, queued.length),
          shortcut: getShortcutHint("undo"),
          onUndo: () => {
            undoBatch(batch);
          },
        });
      } else {
        // Undo must not reach past this action to the one before it.
        lastAction.current = null;
        releaseLatestToastUndo();
        toast.success(action.done(i18n, queued.length));
      }
      const failedCount = threadKeys.length - queued.length;
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            action.queueFailed(i18n, failedCount, threadKeys.length),
            rejectionCodes,
          ),
        );
      }
      if (action.removesFromView)
        onRemoved?.(queued.map((target) => target.key));
      return queued.map((target) => target.key);
    },
    [
      client,
      enqueueTargets,
      i18n,
      onRemoved,
      resolveTargets,
      revertSteps,
      undoBatch,
    ],
  );

  const runUndoable = useCallback(
    (action: UndoableAction, threadKeys: string[]) => {
      // Queued one after another, so the Undo toast and `z` always belong to
      // the action that finished last, even when one is still being queued.
      const admission = pendingUndoable.current.then(() =>
        admitUndoable(action, threadKeys),
      );
      pendingUndoable.current = admission.catch(() => undefined);
      return admission;
    },
    [admitUndoable],
  );

  // Undo pressed while the last action is still being queued has neither its
  // toast nor its batch to act on yet, so it would otherwise do nothing or
  // undo the action before it.
  const waitForPendingUndoable = useCallback(() => pendingUndoable.current, []);

  const setReadState = useCallback(
    async (threadKeys: string[], read: boolean, notifySuccess = true) => {
      const targets = resolveTargets(threadKeys);
      const { snapshots, rejectionCodes } = await enqueueTargets(targets, {
        kind: "set_read",
        read,
      });
      const failedCount = threadKeys.length - snapshots.length;
      if (snapshots.length && notifySuccess) {
        toast.success(
          read
            ? t(i18n)`${plural(snapshots.length, {
                one: "Marked as read",
                other: "Marked # conversations as read",
              })}`
            : t(i18n)`${plural(snapshots.length, {
                one: "Marked as unread",
                other: "Marked # conversations as unread",
              })}`,
        );
      }
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            getReadQueueFailedCopy(i18n, {
              read,
              failedCount,
              total: threadKeys.length,
            }),
            rejectionCodes,
          ),
        );
      }
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, resolveTargets],
  );

  const setStarredState = useCallback(
    async (threadKeys: string[], starred: boolean) => {
      const { snapshots, rejectionCodes } = await enqueueTargets(
        resolveTargets(threadKeys),
        { kind: "set_starred", starred },
      );
      if (snapshots.length < threadKeys.length) {
        toast.error(
          enqueueFailureCopy(
            t(i18n)`Couldn’t update stars for all conversations`,
            rejectionCodes,
          ),
        );
      }
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, resolveTargets],
  );

  const snooze = useCallback(
    async (threadKeys: string[], snoozedUntil: Date) => {
      const targets = resolveTargets(threadKeys);
      const { snapshots, rejectionCodes } = await enqueueTargets(targets, {
        kind: "snooze",
        untilMs: snoozedUntil.getTime(),
      });
      const total = threadKeys.length;
      const failedCount = total - snapshots.length;
      if (snapshots.length) {
        const snoozedUntilLabel = formatDayAtTime(snoozedUntil, i18n);
        toast.success(
          t(i18n)`${plural(snapshots.length, {
            one: `Snoozed until ${snoozedUntilLabel}`,
            other: "Snoozed # conversations",
          })}`,
        );
      }
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            failedCount === threadKeys.length
              ? t(i18n)`${plural(threadKeys.length, {
                  one: "Couldn't queue snoozing",
                  other: "Couldn't queue snoozing conversations",
                })}`
              : t(i18n)`${plural(failedCount, {
                  one: `Couldn't queue # of ${total} for snoozing`,
                  other: `Couldn't queue # of ${total} for snoozing`,
                })}`,
            rejectionCodes,
          ),
        );
      }
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, resolveTargets],
  );

  const markSpam = useCallback(
    async (threadKeys: string[]) => {
      const targets = resolveTargets(threadKeys);
      const { snapshots, rejectionCodes } = await enqueueTargets(targets, {
        kind: "set_spam",
        spam: true,
      });
      const total = threadKeys.length;
      const failedCount = total - snapshots.length;
      if (snapshots.length) {
        toast.success(
          t(i18n)`${plural(snapshots.length, {
            one: "Marked as spam",
            other: "Marked # conversations as spam",
          })}`,
        );
      }
      if (failedCount) {
        toast.error(
          enqueueFailureCopy(
            failedCount === threadKeys.length
              ? t(i18n)`Couldn't queue marking as spam`
              : t(i18n)`${plural(failedCount, {
                  one: `Couldn't queue # of ${total} as spam`,
                  other: `Couldn't queue # of ${total} as spam`,
                })}`,
            rejectionCodes,
          ),
        );
      }
      onRemoved?.(snapshots.map((snapshot) => snapshot.key));
      return snapshots.map((snapshot) => snapshot.key);
    },
    [enqueueTargets, i18n, onRemoved, resolveTargets],
  );

  return {
    archive: useCallback(
      (threadKeys: string[]) => runUndoable(ARCHIVE, threadKeys),
      [runUndoable],
    ),
    moveToInbox: useCallback(
      (threadKeys: string[]) => runUndoable(MOVE_TO_INBOX, threadKeys),
      [runUndoable],
    ),
    putBack: useCallback(
      (threadKeys: string[], folder: "trash" | "spam") =>
        runUndoable(
          folder === "trash" ? PUT_BACK_FROM_TRASH : PUT_BACK_FROM_SPAM,
          threadKeys,
        ),
      [runUndoable],
    ),
    trash: useCallback(
      (threadKeys: string[]) => runUndoable(TRASH, threadKeys),
      [runUndoable],
    ),
    applyLabel: useCallback(
      (
        threadKeys: string[],
        labelId: string,
        { archive = false }: { archive?: boolean } = {},
      ) => runUndoable(labelAction(labelId, archive), threadKeys),
      [runUndoable],
    ),
    moveToFolder: useCallback(
      (threadKeys: string[], folderId: string) =>
        runUndoable(
          {
            // Undo would need each message's previous folder, which the
            // list doesn't carry.
            steps: [{ change: { kind: "move", folderId } }],
            done: movedCopy,
            queueFailed: movingQueueFailedCopy,
            removesFromView: true,
          },
          threadKeys,
        ),
      [runUndoable],
    ),
    markRead: useCallback(
      (threadKeys: string[]) => setReadState(threadKeys, true, false),
      [setReadState],
    ),
    markSpam,
    setReadState,
    setStarredState,
    snooze,
    undo,
    waitForPendingUndoable,
  };
}

const PLACEMENT_WAIT_MS = 1000;

const ARCHIVE: UndoableAction = {
  steps: [{ change: { kind: "archive" }, compensation: { kind: "unarchive" } }],
  done: (i18n, count) =>
    t(i18n)`${plural(count, {
      one: "Archived",
      other: "Archived # conversations",
    })}`,
  queueFailed: (i18n, failedCount, total) =>
    failedCount === total
      ? t(i18n)`Couldn't queue archiving`
      : t(i18n)`${plural(failedCount, {
          one: `Couldn't queue # of ${total} for archiving`,
          other: `Couldn't queue # of ${total} for archiving`,
        })}`,
  removesFromView: true,
};

const MOVE_TO_INBOX: UndoableAction = {
  steps: [{ change: { kind: "unarchive" }, compensation: { kind: "archive" } }],
  done: (i18n, count) =>
    t(i18n)`${plural(count, {
      one: "Moved to inbox",
      other: "Moved # conversations to inbox",
    })}`,
  queueFailed: (i18n, failedCount, total) =>
    failedCount === total
      ? t(i18n)`Couldn't queue moving to inbox`
      : t(i18n)`${plural(failedCount, {
          one: `Couldn't queue # of ${total} for moving to inbox`,
          other: `Couldn't queue # of ${total} for moving to inbox`,
        })}`,
  removesFromView: true,
};

const PUT_BACK_FROM_TRASH: UndoableAction = {
  ...MOVE_TO_INBOX,
  steps: [
    {
      change: { kind: "restore_from_trash" },
      compensation: { kind: "trash" },
    },
  ],
};

const PUT_BACK_FROM_SPAM: UndoableAction = {
  ...MOVE_TO_INBOX,
  steps: [
    {
      change: { kind: "set_spam", spam: false },
      compensation: { kind: "set_spam", spam: true },
    },
  ],
};

const TRASH: UndoableAction = {
  steps: [
    {
      change: { kind: "trash" },
      // Gmail only lifts the Trash label, so when the messages that held the
      // inbox are known, Undo gives it back to those and not to the whole
      // conversation.
      compensation: { kind: "restore_from_trash" },
      restoresInbox: true,
    },
  ],
  done: (i18n, count) =>
    t(i18n)`${plural(count, {
      one: "Deleted",
      other: "Deleted # conversations",
    })}`,
  queueFailed: (i18n, failedCount, total) =>
    failedCount === total
      ? t(i18n)`Couldn't queue deletion`
      : t(i18n)`${plural(failedCount, {
          one: `Couldn't queue # of ${total} for deletion`,
          other: `Couldn't queue # of ${total} for deletion`,
        })}`,
  removesFromView: true,
};

function labelAction(labelId: string, archive: boolean): UndoableAction {
  const label = (present: boolean): MetadataChange => ({
    kind: "set_membership",
    membership: "label",
    id: labelId,
    present,
  });
  const steps: UndoableAction["steps"] = [
    {
      change: label(true),
      compensation: label(false),
      compensates: (target) => !target.labelIds.includes(labelId),
    },
  ];
  if (!archive) {
    return {
      steps,
      done: (i18n, count) =>
        t(i18n)`${plural(count, {
          one: "Label applied",
          other: "Label applied to # conversations",
        })}`,
      queueFailed: (i18n, failedCount, total) =>
        failedCount === total
          ? t(i18n)`Couldn't queue labeling`
          : t(i18n)`${plural(failedCount, {
              one: `Couldn't queue # of ${total} for labeling`,
              other: `Couldn't queue # of ${total} for labeling`,
            })}`,
      removesFromView: false,
    };
  }
  return {
    steps: [
      ...steps,
      { change: { kind: "archive" }, compensation: { kind: "unarchive" } },
    ],
    done: movedCopy,
    queueFailed: movingQueueFailedCopy,
    removesFromView: true,
  };
}

function movedCopy(i18n: I18n, count: number) {
  return t(i18n)`${plural(count, {
    one: "Moved",
    other: "Moved # conversations",
  })}`;
}

function movingQueueFailedCopy(i18n: I18n, failedCount: number, total: number) {
  return failedCount === total
    ? t(i18n)`Couldn't queue moving`
    : t(i18n)`${plural(failedCount, {
        one: `Couldn't queue # of ${total} for moving`,
        other: `Couldn't queue # of ${total} for moving`,
      })}`;
}

function getReadQueueFailedCopy(
  i18n: I18n,
  {
    read,
    failedCount,
    total,
  }: { read: boolean; failedCount: number; total: number },
) {
  if (failedCount === total) {
    return read
      ? t(i18n)`Couldn't queue marking as read`
      : t(i18n)`Couldn't queue marking as unread`;
  }
  return read
    ? t(i18n)`${plural(failedCount, {
        one: `Couldn't queue # of ${total} as read`,
        other: `Couldn't queue # of ${total} as read`,
      })}`
    : t(i18n)`${plural(failedCount, {
        one: `Couldn't queue # of ${total} as unread`,
        other: `Couldn't queue # of ${total} as unread`,
      })}`;
}

function enqueueFailureCopy(generic: string, rejectionCodes: string[]) {
  return admissionRejectionCopy(rejectionCodes[0]) ?? generic;
}
