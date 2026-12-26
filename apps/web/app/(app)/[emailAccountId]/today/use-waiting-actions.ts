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
// A request that never ends must not block "Follow up" for that email.
const TEXT_REQUEST_MS = 60_000;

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
  const writing = useRef(new Set<string>());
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
    (row: LateRow) =>
      track(`finish:${row.emailAccountId}:${row.threadId}`, async () => {
        const { emailAccountId, threadId, messageId } = row;
        hideWaitingThread(emailAccountId, threadId);
        const result = await finishWaitingAction(emailAccountId, {
          threadId,
        }).catch(() => undefined);
        if (!result?.data) {
          showWaitingThread(emailAccountId, threadId);
          toastError({
            description: t`Couldn't mark this as done. Try again.`,
          });
          return;
        }
        const { changes } = result.data;
        onChanged();
        // Another press or tab finished it first: nothing changed here to undo.
        if (!changes.length) return;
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
      }),
    [onChanged, t, track],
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
        // A text still being written for this email: a second press starts nothing.
        if (writing.current.has(textKey) && !texts.current.has(textKey)) return;
        const html = await getText({
          texts: texts.current,
          writing: writing.current,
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
  writing,
  key,
  emailAccountId,
  threadId,
  messageId,
}: {
  texts: Map<string, string>;
  writing: Set<string>;
  key: string;
  emailAccountId: string;
  threadId: string;
  messageId: string;
}) {
  const known = texts.get(key);
  if (known !== undefined) return known;
  writing.add(key);
  let expired = false;
  const expiry = setTimeout(() => {
    expired = true;
    writing.delete(key);
  }, TEXT_REQUEST_MS);
  const written = draftFollowUpTextAction(emailAccountId, {
    threadId,
    messageId,
  })
    .then((result) => {
      const html = result?.data?.html ?? undefined;
      // A text that arrives late is kept for the next press.
      if (html) texts.set(key, html);
      return html;
    })
    .catch(() => undefined)
    .finally(() => {
      clearTimeout(expiry);
      // After the expiry a newer request may hold the key.
      if (!expired) writing.delete(key);
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), TEXT_WAIT_MS);
  });
  try {
    return await Promise.race([written, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
