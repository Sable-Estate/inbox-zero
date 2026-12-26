"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useLingui } from "@lingui/react/macro";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useComposeModal } from "@/providers/ComposeModalProvider";
import { toastError, toastInfo, toastUndo } from "@/components/Toast";
import {
  draftFollowUpTextAction,
  finishWaitingAction,
  prepareFollowUpAction,
  undoFinishWaitingAction,
} from "@/utils/actions/waiting";
import { hideWaitingThread, showWaitingThread } from "@/store/answered-threads";
import {
  buildFollowUpReply,
  getFollowUpDraftSessionId,
} from "@/app/(app)/[emailAccountId]/today/follow-up-reply";
import { openMailHref } from "@/app/(app)/[emailAccountId]/today/today-rows";

// After this long the window opens without text: the person is not kept waiting.
const TEXT_WAIT_MS = 10_000;

type LateRow = {
  emailAccountId: string;
  threadId: string;
  messageId: string;
};

export function useWaitingActions({
  onChanged,
}: {
  /** Called once the person's mail changed under the list, to read it again. */
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const { emailAccount } = useAccount();
  const { popOutReply } = useComposeModal();
  // Text written for a press, kept for the next press on the same email.
  const texts = useRef(new Map<string, string>());
  const running = useRef(new Set<string>());
  const [busy, setBusy] = useState<string[]>([]);

  const track = useCallback(async (key: string, work: () => Promise<void>) => {
    if (running.current.has(key)) return;
    running.current.add(key);
    setBusy([...running.current]);
    try {
      await work();
    } finally {
      running.current.delete(key);
      setBusy([...running.current]);
    }
  }, []);

  const finish = useCallback(
    async (row: LateRow) => {
      const { emailAccountId, threadId, messageId } = row;
      hideWaitingThread(emailAccountId, threadId);
      const result = await finishWaitingAction(emailAccountId, {
        threadId,
      }).catch(() => undefined);
      if (!result?.data) {
        showWaitingThread(emailAccountId, threadId);
        toastError({ description: t`Couldn't mark this as done. Try again.` });
        return;
      }
      const { changes } = result.data;
      onChanged();
      toastUndo({
        message: t`Marked as done`,
        onUndo: async () => {
          const undone = await undoFinishWaitingAction(emailAccountId, {
            threadId,
            messageId,
            changes,
          }).catch(() => undefined);
          if (undone && !undone.serverError && !undone.validationErrors) {
            showWaitingThread(emailAccountId, threadId);
            onChanged();
            return;
          }
          toastError({
            description: t`Couldn't undo this. An answer may have come in, so it stays done.`,
          });
        },
      });
    },
    [onChanged, t],
  );

  const followUp = useCallback(
    (row: LateRow) =>
      track(`${row.emailAccountId}:${row.threadId}`, async () => {
        const { emailAccountId, threadId } = row;
        const prepared = await prepareFollowUpAction(emailAccountId, {
          threadId,
        }).catch(() => undefined);
        const data = prepared?.data;
        if (!data) {
          toastError({ description: t`Couldn't open this. Try again.` });
          return;
        }
        if (data.status === "answered") {
          hideWaitingThread(emailAccountId, threadId);
          toastInfo({
            title: t`They answered`,
            description: t`This email is no longer waiting for a reply.`,
          });
          return;
        }
        if (data.status === "draft-exists") {
          router.push(openMailHref(emailAccountId, threadId));
          return;
        }
        const { message } = data;
        const textKey = `${emailAccountId}:${threadId}:${message.id}`;
        const html = await getText({
          texts: texts.current,
          key: textKey,
          emailAccountId,
          threadId,
          messageId: message.id,
        });
        popOutReply({
          emailAccountId,
          draftSessionId: getFollowUpDraftSessionId(message.id),
          draftKeyMessageId: message.id,
          draftMode: "reply",
          replyingToEmail: buildFollowUpReply({
            message,
            draftHtml: html ?? "",
            timeZone: emailAccount?.timezone,
          }),
        });
      }),
    [emailAccount?.timezone, popOutReply, router, t, track],
  );

  return { finish, followUp, busy };
}

async function getText({
  texts,
  key,
  emailAccountId,
  threadId,
  messageId,
}: {
  texts: Map<string, string>;
  key: string;
  emailAccountId: string;
  threadId: string;
  messageId: string;
}) {
  const known = texts.get(key);
  if (known !== undefined) return known;
  const writing = draftFollowUpTextAction(emailAccountId, {
    threadId,
    messageId,
  })
    .then((result) => {
      const html = result?.data?.html ?? undefined;
      // A text that arrives late is kept for the next press.
      if (html) texts.set(key, html);
      return html;
    })
    .catch(() => undefined);
  const timeout = new Promise<undefined>((resolve) =>
    setTimeout(() => resolve(undefined), TEXT_WAIT_MS),
  );
  return Promise.race([writing, timeout]);
}
