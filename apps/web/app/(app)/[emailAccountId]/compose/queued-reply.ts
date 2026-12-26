import type { MailClient } from "@inboxzero/mail-core/engine";
import {
  OFFLINE_DISPATCH_HOLD_MS,
  type OperationState,
} from "@inboxzero/mail-core/operations";
import type { QueryHandle } from "@inboxzero/mail-core/queries";
import type { SendEmailBody } from "@/utils/types/mail";
import { sendEmailToDraftContent } from "@/utils/mail-engine/draft-content";
import type { ComposeAttachmentReference } from "@/utils/mail-engine/reply-drafts";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";
import { getUndoSendHoldUntil } from "./undo-send";
import { unmarkThreadAnswered } from "@/store/answered-threads";

export const READER_EMAIL_SETTLEMENT_TIMEOUT_MS = 15_000;

export type ReaderEmailOutcome =
  | { status: "sent"; messageId: string; threadId: string }
  | {
      status: "queued";
      reason: "offline" | "pending" | "blocked_auth";
      threadId: string;
      /** The outbox command, which may differ from the compose's own id after an undone send. */
      operationId: string;
    }
  | {
      status: "held";
      holdUntil: number;
      mutationId: string;
      threadId: string;
    }
  | { status: "uncertain"; ownsNotification: boolean; threadId: string }
  | { status: "failed"; error: string; ownsNotification: boolean }
  | { status: "cancelled" };

const UNDONE_SEND_LOOKUP_TIMEOUT_MS = 2000;
const MAX_RESEND_ATTEMPTS = 20;

type QueueReaderEmailOptions = {
  client: MailClient;
  email: SendEmailBody;
  emailAccountId: string;
  messageIds: string[];
  online: boolean;
  /**
   * Called with the send's operation id just before it can appear in the
   * thread. What it returns is called if the send is not admitted.
   */
  onSubmitting?: (operationId: string) => () => void;
  onQueued?: (operationId: string) => Promise<void>;
  mutationId?: string;
  holdForUndo?: boolean;
  /** The mailbox draft's saved copies, which the queued send replaces. */
  providerDraftMessageIds?: string[];
  /** The files on the mailbox draft, kept so an undone send lists them. */
  attachments?: ComposeAttachmentReference[];
  settlementTimeoutMs?: number;
  threadId: string;
};

export async function queueReaderEmail(
  options: QueueReaderEmailOptions,
): Promise<ReaderEmailOutcome> {
  const { client, emailAccountId, mutationId } = options;
  if (!mutationId) {
    return queueReaderEmailOnce(options, crypto.randomUUID());
  }
  // An undone send keeps its command id, so resending the restored draft moves
  // to the next id in the chain. Deriving ids keeps a send that is still
  // pending anywhere in the chain blocking duplicates.
  for (let attempt = 0; ; attempt += 1) {
    const commandId = sendCommandId(mutationId, attempt);
    try {
      return await queueReaderEmailOnce(options, commandId);
    } catch (error) {
      if (
        !(error instanceof ConflictingSendError) ||
        attempt >= MAX_RESEND_ATTEMPTS ||
        !(await wasSendUndone(client, emailAccountId, commandId))
      ) {
        throw error;
      }
    }
  }
}

async function queueReaderEmailOnce(
  {
    client,
    email,
    emailAccountId,
    messageIds,
    online,
    onSubmitting,
    onQueued,
    holdForUndo,
    providerDraftMessageIds,
    attachments,
    settlementTimeoutMs = READER_EMAIL_SETTLEMENT_TIMEOUT_MS,
    threadId,
  }: QueueReaderEmailOptions,
  commandId: string,
): Promise<ReaderEmailOutcome> {
  const draftId = commandId;
  const content = sendEmailToDraftContent(
    email,
    threadId,
    providerDraftMessageIds,
    attachments,
  );
  const draftRevision = await saveSendableDraft(client, {
    accountId: emailAccountId,
    draftId,
    content,
  });
  // A tab running older code owns the engine and its schema drops `sendFrom`.
  // Sending then would leave from the wrong mailbox.
  if (email.sendFrom) {
    const saved = await client.readDraft({
      accountId: emailAccountId,
      draftId,
    });
    if (
      saved.status !== "found" ||
      saved.content.sendFrom?.emailAccountId !== email.sendFrom.emailAccountId
    )
      throw new Error("Reload your other tabs, then send again.");
  }
  const nowMs = Date.now();
  const undoHoldUntil = holdForUndo
    ? getUndoSendHoldUntil(online, nowMs)
    : undefined;
  const revertSubmitting = onSubmitting?.(commandId);
  const admission = await client
    .submitSend({
      commandId,
      conversationId: threadId,
      draft: { accountId: emailAccountId, draftId },
      draftRevision,
      notBeforeMs: !online ? nowMs + OFFLINE_DISPATCH_HOLD_MS : undoHoldUntil,
      replyTo: messageIds[0]
        ? { accountId: emailAccountId, messageId: messageIds[0] }
        : null,
    })
    .catch((error: unknown) => {
      revertSubmitting?.();
      throw error;
    });
  if (admission.status === "rejected") {
    revertSubmitting?.();
    const copy = admissionRejectionCopy(admission.code);
    if (!copy && admission.code === "invalid") {
      throw new ConflictingSendError();
    }
    throw new Error(copy ?? "Could not queue this email. Try again.");
  }
  await onQueued?.(commandId);
  if (undoHoldUntil !== undefined) {
    return {
      status: "held",
      holdUntil: undoHoldUntil,
      mutationId: commandId,
      threadId,
    };
  }
  if (!online) {
    return {
      status: "queued",
      reason: "offline",
      threadId,
      operationId: commandId,
    };
  }

  return waitForSettlement({
    accountId: emailAccountId,
    client,
    operationId: commandId,
    settlementTimeoutMs,
    threadId,
  });
}

export function waitForReaderEmailSettlement(options: {
  client: MailClient;
  accountId: string;
  mutationId: string;
  settlementTimeoutMs?: number;
  threadId: string;
}) {
  return waitForSettlement({
    accountId: options.accountId,
    client: options.client,
    operationId: options.mutationId,
    settlementTimeoutMs:
      options.settlementTimeoutMs ?? READER_EMAIL_SETTLEMENT_TIMEOUT_MS,
    threadId: options.threadId,
  });
}

const QUEUED_WATCH_STEP_MS = 60_000;
const QUEUED_WATCH_STEPS = 60;

/**
 * Follows a send that is still queued (offline, waiting for sign-in) until the
 * mailbox settles it, for about an hour at most.
 */
export async function waitForQueuedSendToEnd(options: {
  client: MailClient;
  accountId: string;
  operationId: string;
  threadId: string;
}): Promise<ReaderEmailOutcome> {
  let outcome: ReaderEmailOutcome = {
    status: "queued",
    reason: "pending",
    threadId: options.threadId,
    operationId: options.operationId,
  };
  for (let step = 0; step < QUEUED_WATCH_STEPS; step += 1) {
    outcome = await waitForSettlement({
      ...options,
      settlementTimeoutMs: QUEUED_WATCH_STEP_MS,
    });
    if (outcome.status !== "queued") return outcome;
    // A send waiting for sign-in reports at once, so the next look waits.
    if (outcome.reason === "blocked_auth")
      await new Promise((resolve) => setTimeout(resolve, QUEUED_WATCH_STEP_MS));
  }
  return outcome;
}

/**
 * Follows a queued answer to its end. Any end but "sent" (failed, uncertain,
 * or still waiting when the watch is over) takes the answered mark away, so
 * the next read of the mailbox decides.
 */
export async function unmarkWhenQueuedSendDoesNotSend(
  options: Parameters<typeof waitForQueuedSendToEnd>[0],
) {
  const outcome = await waitForQueuedSendToEnd(options).catch(() => undefined);
  if (outcome?.status !== "sent")
    unmarkThreadAnswered(
      options.accountId,
      options.threadId,
      options.operationId,
    );
}

class ConflictingSendError extends Error {
  constructor() {
    super(
      "This reply is already queued with different content. Check the thread delivery status.",
    );
  }
}

function wasSendUndone(
  client: MailClient,
  accountId: string,
  operationId: string,
) {
  const handle = client.observeOperation({ accountId, operationId });
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (undone: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      unsubscribe();
      handle.close();
      resolve(undone);
    };
    const inspect = () => {
      const snapshot = handle.getSnapshot();
      if (snapshot.status === "loading") return;
      const status = snapshot.data?.status;
      finish(status === "cancelled" || status === "superseded");
    };
    const unsubscribe = handle.subscribe(inspect);
    const timeout = setTimeout(
      () => finish(false),
      UNDONE_SEND_LOOKUP_TIMEOUT_MS,
    );
    inspect();
  });
}

async function saveSendableDraft(
  client: MailClient,
  input: {
    accountId: string;
    draftId: string;
    content: ReturnType<typeof sendEmailToDraftContent>;
  },
) {
  let expectedRevision: number | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const saved = await client.saveDraft({
      key: { accountId: input.accountId, draftId: input.draftId },
      expectedRevision,
      content: input.content,
    });
    if (saved.status === "saved") return saved.draftRevision;
    if (saved.status === "rejected") {
      throw new Error("Could not save this email on the device.");
    }
    if (saved.currentDraftRevision == null) {
      throw new Error("Could not save this email on the device.");
    }
    if (expectedRevision === saved.currentDraftRevision) {
      return saved.currentDraftRevision;
    }
    expectedRevision = saved.currentDraftRevision;
  }
  throw new Error("Could not save this email on the device.");
}

async function waitForSettlement({
  client,
  accountId,
  operationId,
  settlementTimeoutMs,
  threadId,
}: {
  client: MailClient;
  accountId: string;
  operationId: string;
  settlementTimeoutMs: number;
  threadId: string;
}): Promise<ReaderEmailOutcome> {
  const handle = client.observeOperation({
    accountId,
    operationId,
  });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: ReaderEmailOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      unsubscribe();
      handle.close();
      resolve(outcome);
    };
    const inspect = () => {
      if (settled) return;
      const outcome = operationOutcome(handle, threadId, operationId);
      if (outcome) finish(outcome);
    };
    const unsubscribe = handle.subscribe(inspect);
    const timeout = setTimeout(
      () =>
        finish({
          status: "queued",
          reason: "pending",
          threadId,
          operationId,
        }),
      settlementTimeoutMs,
    );
    inspect();
  });
}

function operationOutcome(
  handle: QueryHandle<OperationState>,
  threadId: string,
  operationId: string,
): ReaderEmailOutcome | undefined {
  const operation = handle.getSnapshot().data;
  if (!operation) return;
  if (operation.status === "succeeded") {
    return {
      status: "sent",
      messageId: operation.sentMessage?.messageId ?? "",
      threadId: operation.sentMessage?.conversationId ?? threadId,
    };
  }
  if (operation.status === "failed" || operation.status === "needs_attention") {
    return {
      status: "failed",
      error: operation.error?.code ?? "There was an error sending the email",
      ownsNotification: true,
    };
  }
  if (operation.status === "uncertain") {
    return { status: "uncertain", ownsNotification: true, threadId };
  }
  if (operation.status === "blocked_auth") {
    return {
      status: "queued",
      reason: "blocked_auth",
      threadId,
      operationId,
    };
  }
  if (operation.status === "cancelled" || operation.status === "superseded") {
    return { status: "cancelled" };
  }
}

/** Whether an outbox send came from this compose, including its resends after undo. */
export function isSendCommandFor(operationId: string, mutationId: string) {
  return (
    operationId === mutationId ||
    operationId.startsWith(`${mutationId}${RESEND_SUFFIX}`)
  );
}

const RESEND_SUFFIX = "-retry-";

function sendCommandId(mutationId: string, attempt: number) {
  return attempt === 0 ? mutationId : `${mutationId}${RESEND_SUFFIX}${attempt}`;
}
