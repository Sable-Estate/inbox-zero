import { mailHealthLogger } from "@/utils/email/mail-health";
import { createHash } from "node:crypto";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import {
  assertConfirmedAttachments,
  discardComposeDraft,
  discardDraftReplacedBySend,
} from "@/utils/email/compose-draft";
import { copyDraftToMailbox, DraftCopyError } from "@/utils/email/move-draft";
import {
  createSendFromProvider,
  getSendFromMailbox,
  signInAgainMessage,
} from "@/utils/email/send-from-mailbox";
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

const PROCESSING_LEASE_MS = 2 * 60 * 1000;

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
      getEmailProvider,
      logger,
    });
    return { status: "already_applied" as const, result: existing.result };
  }
  if (existing.status === EmailSendOperationStatus.UNCERTAIN) {
    return { status: "uncertain" as const };
  }
  if (!existing.created) {
    const staleBefore = new Date(Date.now() - PROCESSING_LEASE_MS);
    const stale = await prisma.emailSendOperation.updateMany({
      where: {
        id: existing.id,
        status: EmailSendOperationStatus.PROCESSING,
        processingStartedAt: { lte: staleBefore },
      },
      data: { status: EmailSendOperationStatus.UNCERTAIN },
    });
    if (stale.count) logger.warn("Email send processing lease expired");
    return stale.count
      ? { status: "uncertain" as const }
      : { status: "retry" as const };
  }

  let stage: "provider_setup" | "copy" | "send" | "persist_result" =
    "provider_setup";
  // Which mailbox the letter leaves from, so errors are read for that one.
  let senderProvider = provider;
  let signInAddress: string | null = null;
  let copy: { id: string; provider: EmailProvider } | null = null;
  try {
    const homeProvider = await getEmailProvider();
    let emailProvider = homeProvider;
    let email = input.email;
    let sendThreadId: string | null = input.threadId;
    let trackingAccountId = emailAccountId;
    const sendFrom = input.email.sendFrom;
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
      if (input.email.providerDraftId) {
        stage = "copy";
        if (input.email.confirmedAttachments)
          await assertConfirmedAttachments({
            draftId: input.email.providerDraftId,
            provider: homeProvider,
            confirmed: input.email.confirmedAttachments,
          }).catch((error) => {
            throw new DraftCopyError("source", error);
          });
        const copyId = await copyDraftToMailbox({
          source: homeProvider,
          target: emailProvider,
          draftId: input.email.providerDraftId,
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
        });
        copy = { id: copyId, provider: emailProvider };
        email = { ...email, providerDraftId: copyId };
      }
    }
    stage = "send";
    const result = await sendHtmlEmailWithOpenTracking({
      emailAccountId: trackingAccountId,
      threadId: sendThreadId,
      email,
      emailProvider,
      logger,
    });
    stage = "persist_result";
    await prisma.emailSendOperation.update({
      where: { id: existing.id },
      data: { result, status: EmailSendOperationStatus.SENT },
    });
    await removeReplacedDrafts({
      emailAccountId,
      email: input.email,
      getEmailProvider: async () => homeProvider,
      logger,
    });
    return { status: "applied" as const, result };
  } catch (rawError) {
    const copyFailure =
      rawError instanceof DraftCopyError ? rawError : undefined;
    const error = copyFailure?.cause ?? rawError;
    logger.error("Email send operation failed", { error, stage });
    // A copy that was made but not sent is removed, so the next try starts clean.
    const removeCopy = async () => {
      if (copy) await copy.provider.deleteDraft(copy.id).catch(() => false);
    };
    const chosenMailboxFailed =
      signInAddress !== null && copyFailure?.side !== "source";
    const failedProvider = chosenMailboxFailed ? senderProvider : provider;
    if (
      stage !== "persist_result" &&
      isEmailProviderRateLimitError({ error, provider: failedProvider })
    ) {
      await removeCopy();
      await prisma.emailSendOperation.deleteMany({
        where: { id: existing.id },
      });
      return { status: "retry" as const };
    }
    if (
      stage !== "persist_result" &&
      classifyEmailAccountProviderIssue({
        error,
        provider: failedProvider as "google" | "microsoft",
      })
    ) {
      await removeCopy();
      await prisma.emailSendOperation.deleteMany({
        where: { id: existing.id },
      });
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
      await prisma.emailSendOperation.deleteMany({
        where: { id: existing.id },
      });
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
      await prisma.emailSendOperation.deleteMany({
        where: { id: existing.id },
      });
      return {
        status: "rejected" as const,
        error:
          error instanceof SafeError
            ? (error.safeMessage ?? error.message)
            : "Could not prepare the email account. Please try again.",
      };
    }
    await prisma.emailSendOperation.updateMany({
      where: { id: existing.id, status: EmailSendOperationStatus.PROCESSING },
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
}: {
  emailAccountId: string;
  mutationId: string;
  payloadHash: string;
}) {
  try {
    const operation = await prisma.emailSendOperation.create({
      data: {
        clientMutationId: mutationId,
        emailAccountId,
        payloadHash,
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
// draft is always the home mailbox's, also when the letter left from another.
async function removeReplacedDrafts({
  emailAccountId,
  email,
  getEmailProvider,
  logger,
}: {
  emailAccountId: string;
  email: DurableEmailSendBody["email"];
  getEmailProvider: () => Promise<EmailProvider>;
  logger: Logger;
}) {
  try {
    const provider = await getEmailProvider();
    if (email.replacesDraftOfSession)
      await discardDraftReplacedBySend({
        emailAccountId,
        sessionId: email.replacesDraftOfSession,
        provider,
      });
    // A send through the draft consumes it; a copy-and-send does not.
    if (email.sendFrom && email.providerDraftId)
      await discardComposeDraft({ draftId: email.providerDraftId, provider });
  } catch (error) {
    logger.warn("Could not remove the draft a send replaced", { error });
  }
}
