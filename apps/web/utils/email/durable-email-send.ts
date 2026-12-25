import { mailHealthLogger } from "@/utils/email/mail-health";
import { createHash } from "node:crypto";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import {
  assertConfirmedAttachments,
  discardDraftReplacedBySend,
  discardWithRetry,
} from "@/utils/email/compose-draft";
import {
  copyDraftToMailbox,
  DraftCopyError,
  MISSING_DRAFT_MESSAGE,
} from "@/utils/email/move-draft";
import {
  FORWARD_FROM_OTHER_MESSAGE,
  createSendFromProvider,
  getSendFromMailbox,
  signInAgainMessage,
} from "@/utils/email/send-from-mailbox";
import {
  deleteStoredCopy,
  isLeaseExpired,
  PROCESSING_LEASE_MS,
  readSendStage,
  type SendStage,
} from "@/utils/email/send-operation-stage";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import type { EmailProvider } from "@/utils/email/types";
import { MAIL_MUTATION_RETRY_WINDOW_MS } from "@/utils/email/send-operation-policy";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { isDuplicateError } from "@/utils/prisma-helpers";
import { sendHtmlEmailWithOpenTracking } from "@/utils/email/sent-message-open/sent-message-open.server";
import type { DurableEmailSendBody } from "./durable-email-send.validation";

export async function executeDurableEmailSend({
  emailAccountId,
  getEmailProvider,
  heldForUndo,
  input,
  logger,
  provider,
}: {
  emailAccountId: string;
  getEmailProvider: () => Promise<EmailProvider>;
  heldForUndo?: boolean;
  // A scheduled new message has no thread until the provider accepts the send.
  input: Omit<DurableEmailSendBody, "threadId"> & { threadId: string | null };
  logger: Logger;
  provider: string;
}) {
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        threadId: input.threadId,
        messageIds: input.messageIds,
        email: input.email,
        queuedAt: input.queuedAt,
      }),
    )
    .digest("hex");
  // Choosing the mailbox the letter is already in is not a choice.
  const { sendFrom: chosen, ...homeLetter } = input.email;
  const sendFrom =
    chosen && chosen.emailAccountId !== emailAccountId ? chosen : undefined;
  if (sendFrom && input.email.replyToEmail?.forwardedMessageId)
    return {
      status: "rejected" as const,
      error: FORWARD_FROM_OTHER_MESSAGE,
    };
  const found = await findEmailSendOperation(emailAccountId, input.mutationId);
  if (!found && input.queuedAt < Date.now() - MAIL_MUTATION_RETRY_WINDOW_MS) {
    return {
      status: "rejected" as const,
      error: "Queued email is too old to send safely",
    };
  }
  const existing = found
    ? { ...found, created: false }
    : await createEmailSendOperation({
        emailAccountId,
        mutationId: input.mutationId,
        payloadHash,
        result: sendFrom ? { stage: "copy" } : undefined,
      });
  if (existing.payloadHash !== payloadHash) {
    return { status: "rejected" as const, error: "Mutation ID was reused" };
  }
  if (heldForUndo && !existing.created)
    mailHealthLogger.warn("Suppressed duplicate held send attempt");
  logger = logger.with({ mutationId: input.mutationId });
  if (existing.status === EmailSendOperationStatus.SENT) {
    // A repeated dispatch retries cleanup an earlier one could not finish.
    await removeReplacedDrafts({
      emailAccountId,
      email: input.email,
      consumesHomeDraft: !!sendFrom,
      getEmailProvider,
      logger,
    });
    return { status: "already_applied" as const, result: existing.result };
  }
  if (existing.status === EmailSendOperationStatus.UNCERTAIN) {
    return { status: "uncertain" as const };
  }
  const attempt = createAttempt(existing.id, existing.processingStartedAt);
  if (!existing.created) {
    if (!isLeaseExpired(existing.processingStartedAt))
      return { status: "retry" as const };
    const previous = readSendStage(existing.result);
    if (previous?.stage === "copy") {
      // Nothing had left: take the row over, remove what the stopped attempt
      // copied and carry on as the one attempt.
      if (!(await attempt.takeOver({ stage: "copy" }))) return RETRY;
      logger.warn("Took over a send that stopped before it sent");
      await deleteStoredCopy({
        homeEmailAccountId: emailAccountId,
        stage: previous,
        logger,
      });
    } else {
      const stale = await prisma.emailSendOperation.updateMany({
        where: {
          id: existing.id,
          status: EmailSendOperationStatus.PROCESSING,
          processingStartedAt: {
            lte: new Date(Date.now() - PROCESSING_LEASE_MS),
          },
        },
        data: { status: EmailSendOperationStatus.UNCERTAIN },
      });
      if (stale.count) logger.warn("Email send processing lease expired");
      return stale.count
        ? { status: "uncertain" as const }
        : { status: "retry" as const };
    }
  }

  let stage: "provider_setup" | "copy" | "send" | "persist_result" =
    "provider_setup";
  // Which mailbox the letter leaves from, so errors are read for that one.
  let senderProvider = provider;
  let signInAddress: string | null = null;
  let copy: { id: string; provider: EmailProvider } | null = null;
  // Leaving the row alone once another attempt has it.
  const ownRow = () =>
    sendFrom
      ? {
          id: existing.id,
          status: EmailSendOperationStatus.PROCESSING,
          processingStartedAt: attempt.startedAt(),
        }
      : { id: existing.id };
  try {
    const homeProvider = await getEmailProvider();
    let emailProvider = homeProvider;
    let email: DurableEmailSendBody["email"] = homeLetter;
    let sendThreadId: string | null = input.threadId;
    let trackingAccountId = emailAccountId;
    let beforeSend: (() => Promise<void>) | undefined;
    if (sendFrom) {
      const mailbox = await getSendFromMailbox({
        homeEmailAccountId: emailAccountId,
        sendFromEmailAccountId: sendFrom.emailAccountId,
      });
      signInAddress = mailbox.address;
      senderProvider = mailbox.provider;
      trackingAccountId = mailbox.emailAccountId;
      emailProvider = await createSendFromProvider({ mailbox, logger });
      email = toSendFromLetter(input.email);
      // The home thread and message ids mean nothing in the other mailbox.
      sendThreadId = null;
      stage = "copy";
      const draftId = input.email.providerDraftId;
      if (draftId) {
        const listed = await homeProvider
          .getDraftAttachments(draftId)
          .catch((error) => {
            throw new DraftCopyError("source", error);
          });
        if (!listed)
          throw new DraftCopyError(
            "source",
            new SafeError(MISSING_DRAFT_MESSAGE),
          );
        if (input.email.confirmedAttachments)
          await assertConfirmedAttachments({
            draftId,
            provider: homeProvider,
            confirmed: input.email.confirmedAttachments,
          }).catch((error) => {
            throw new DraftCopyError("source", error);
          });
        // A letter without files needs no copy: it is sent as a new message.
        if (listed.attachments.length) {
          const copyId = await copyDraftToMailbox({
            source: homeProvider,
            target: emailProvider,
            draftId,
            content: {
              to: input.email.to,
              cc: input.email.cc,
              bcc: input.email.bcc,
              from: input.email.from,
              subject: input.email.subject,
              messageHtml: input.email.messageHtml,
              replyHeaders: sendFrom.headerMessageId
                ? {
                    headerMessageId: sendFrom.headerMessageId,
                    references: sendFrom.references,
                  }
                : undefined,
            },
            onCreated: async (id) => {
              copy = { id, provider: emailProvider };
              await attempt.advance({
                stage: "copy",
                copyId: id,
                copyEmailAccountId: mailbox.emailAccountId,
              });
            },
            onProgress: () => attempt.renew(),
          });
          email = { ...email, providerDraftId: copyId };
        }
      }
      beforeSend = async () => {
        await attempt.advance({
          stage: "send",
          copyId: copy?.id,
          copyEmailAccountId: copy ? mailbox.emailAccountId : undefined,
        });
        stage = "send";
      };
    } else {
      stage = "send";
    }
    const result = await sendHtmlEmailWithOpenTracking({
      emailAccountId: trackingAccountId,
      threadId: sendThreadId,
      email,
      emailProvider,
      logger,
      beforeSend,
    });
    stage = "persist_result";
    await prisma.emailSendOperation.update({
      where: { id: existing.id },
      data: { result, status: EmailSendOperationStatus.SENT },
    });
    await removeReplacedDrafts({
      emailAccountId,
      email: input.email,
      consumesHomeDraft: !!sendFrom,
      getEmailProvider: async () => homeProvider,
      logger,
    });
    return { status: "applied" as const, result };
  } catch (rawError) {
    const copyFailure =
      rawError instanceof DraftCopyError ? rawError : undefined;
    const error = copyFailure?.cause ?? rawError;
    // A failed copy has already removed itself.
    if (copyFailure) copy = null;
    // A copy that was made but not sent is removed, so the next try starts clean.
    const removeCopy = async () => {
      if (!copy) return;
      const copyId = copy.id;
      if (!(await copy.provider.deleteDraft(copyId).catch(() => false)))
        logger.warn("Could not delete the copy of a letter not sent", {
          copyId,
        });
    };
    if (error instanceof TakenOverError) {
      logger.warn("Another attempt took over this send; this one stops");
      await removeCopy();
      return RETRY;
    }
    logger.error("Email send operation failed", { error, stage });
    const chosenMailboxFailed =
      signInAddress !== null && copyFailure?.side !== "source";
    const failedProvider = chosenMailboxFailed ? senderProvider : provider;
    if (
      stage !== "persist_result" &&
      isEmailProviderRateLimitError({ error, provider: failedProvider })
    ) {
      await removeCopy();
      await prisma.emailSendOperation.deleteMany({ where: ownRow() });
      return { status: "retry" as const };
    }
    const signInIssue =
      classifyEmailAccountProviderIssue({
        error,
        provider: failedProvider as "google" | "microsoft",
      }) ||
      (chosenMailboxFailed && isMicrosoftSignInExpired(error));
    if (stage !== "persist_result" && signInIssue) {
      await removeCopy();
      await prisma.emailSendOperation.deleteMany({ where: ownRow() });
      // The chosen mailbox's sign-in must not block the home mailbox.
      if (chosenMailboxFailed && signInAddress)
        return {
          status: "rejected" as const,
          error: signInAgainMessage(signInAddress),
        };
      return { status: "blocked_auth" as const };
    }
    if (stage === "copy") {
      await removeCopy();
      await prisma.emailSendOperation.deleteMany({ where: ownRow() });
      return {
        status: "rejected" as const,
        error:
          error instanceof SafeError
            ? (error.safeMessage ?? error.message)
            : "Could not prepare the letter in the other mailbox. Nothing was sent.",
      };
    }
    // Providers throw SafeError for checks that run before anything is sent,
    // so the outcome is known and the operation can be retried later.
    if (
      stage === "provider_setup" ||
      (stage === "send" && error instanceof SafeError)
    ) {
      await removeCopy();
      await prisma.emailSendOperation.deleteMany({ where: ownRow() });
      return {
        status: "rejected" as const,
        error:
          error instanceof SafeError
            ? (error.safeMessage ?? error.message)
            : "Could not prepare the email account. Please try again.",
      };
    }
    await prisma.emailSendOperation.updateMany({
      where: {
        id: existing.id,
        status: EmailSendOperationStatus.PROCESSING,
      },
      data: { status: EmailSendOperationStatus.UNCERTAIN },
    });
    return { status: "uncertain" as const };
  }
}

async function findEmailSendOperation(
  emailAccountId: string,
  mutationId: string,
) {
  return prisma.emailSendOperation.findUnique({
    where: {
      emailAccountId_clientMutationId: {
        emailAccountId,
        clientMutationId: mutationId,
      },
    },
  });
}

async function createEmailSendOperation({
  emailAccountId,
  mutationId,
  payloadHash,
  result,
}: {
  emailAccountId: string;
  mutationId: string;
  payloadHash: string;
  result?: SendStage;
}) {
  try {
    const operation = await prisma.emailSendOperation.create({
      data: {
        clientMutationId: mutationId,
        emailAccountId,
        payloadHash,
        ...(result ? { result } : {}),
      },
    });
    return { ...operation, created: true };
  } catch (error) {
    if (!isDuplicateError(error, ["emailAccountId", "clientMutationId"])) {
      throw error;
    }
    const operation = await findEmailSendOperation(emailAccountId, mutationId);
    if (!operation) throw error;
    return { ...operation, created: false };
  }
}

// The letter that goes to the other mailbox: no home ids, no home draft, and
// only the headers its conversation is threaded on.
function toSendFromLetter(email: DurableEmailSendBody["email"]) {
  const { sendFrom, replyToEmail, ...letter } = email;
  return {
    ...letter,
    providerDraftId: undefined,
    confirmedAttachments: undefined,
    replacesDraftOfSession: undefined,
    replyToEmail: sendFrom?.headerMessageId
      ? {
          headerMessageId: sendFrom.headerMessageId,
          references: sendFrom.references,
        }
      : undefined,
  };
}

// The email is out; a leftover draft must not turn that into a failure. The
// drafts are always the home mailbox's, also when the letter left from another.
// The two deletions run on their own, so one failing never skips the other.
async function removeReplacedDrafts({
  emailAccountId,
  email,
  consumesHomeDraft,
  getEmailProvider,
  logger,
}: {
  emailAccountId: string;
  email: DurableEmailSendBody["email"];
  /** A send through the draft consumes it; a copy-and-send does not. */
  consumesHomeDraft: boolean;
  getEmailProvider: () => Promise<EmailProvider>;
  logger: Logger;
}) {
  const sessionId = email.replacesDraftOfSession;
  const homeDraftId = consumesHomeDraft ? email.providerDraftId : undefined;
  if (!sessionId && !homeDraftId) return;
  let provider: EmailProvider;
  try {
    provider = await getEmailProvider();
  } catch {
    logger.warn(
      "Could not reach the mailbox to remove the draft a send replaced",
    );
    return;
  }
  const [session, homeDraft] = await Promise.allSettled([
    sessionId
      ? discardDraftReplacedBySend({ emailAccountId, sessionId, provider })
      : undefined,
    homeDraftId ? discardWithRetry({ draftId: homeDraftId, provider }) : true,
  ]);
  if (session.status === "rejected")
    logger.warn("Could not remove the drafts a send replaced", { sessionId });
  if (homeDraft.status === "rejected" || homeDraft.value === false)
    logger.warn("Could not remove the draft a send replaced", {
      draftId: homeDraftId,
    });
}

const RETRY = { status: "retry" as const };

class TakenOverError extends Error {
  constructor() {
    super("Another attempt has taken over this send");
  }
}

function isMicrosoftSignInExpired(error: unknown) {
  const messages = [
    error instanceof Error ? error.message : undefined,
    error instanceof SafeError ? error.safeMessage : undefined,
    (error as { safeMessage?: unknown } | null)?.safeMessage,
  ];
  return messages.some(
    (message) =>
      typeof message === "string" &&
      message.includes("Microsoft authorization has expired"),
  );
}

// One attempt at a row is known by its processingStartedAt value. Every move
// of the row is conditional on that value, so an attempt another call has taken
// over finds it out at its next step and stops.
function createAttempt(operationId: string, initial: Date) {
  let current = initial;
  async function move(data: { result?: SendStage }) {
    const next = new Date(Math.max(Date.now(), current.getTime() + 1));
    const { count } = await prisma.emailSendOperation.updateMany({
      where: {
        id: operationId,
        status: EmailSendOperationStatus.PROCESSING,
        processingStartedAt: current,
      },
      data: { processingStartedAt: next, ...data },
    });
    if (!count) throw new TakenOverError();
    current = next;
  }
  return {
    startedAt: () => current,
    advance: (stage: SendStage) => move({ result: stage }),
    renew: () => move({}),
    takeOver: (stage: SendStage) =>
      move({ result: stage }).then(
        () => true,
        (error) => {
          if (error instanceof TakenOverError) return false;
          throw error;
        },
      ),
  };
}
