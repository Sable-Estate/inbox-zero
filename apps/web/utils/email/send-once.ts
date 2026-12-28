import { createHash } from "node:crypto";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import type { EmailSendOperation } from "@/generated/prisma/client";
import {
  isLeaseExpired,
  readSendStage,
  type SendStage,
} from "@/utils/email/send-operation-stage";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { isKnownNotSent } from "@/utils/email/sent-message-open/sent-message-open.server";
import { MicrosoftAuthExpiredError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { isDuplicateError } from "@/utils/prisma-helpers";

/** What a recorded send answers with. Empty when the provider gave no id. */
export type SendOnceResult = { messageId: string; threadId: string };

export function hashSendPayload(payload: unknown) {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function findEmailSendOperation(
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

export async function createEmailSendOperation({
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

export class TakenOverError extends Error {
  constructor() {
    super("Another attempt has taken over this send");
  }
}

export type SendAttempt = ReturnType<typeof createAttempt>;

// One attempt at a row is known by its processingStartedAt value. Every move
// of the row is conditional on that value, so an attempt another call has taken
// over finds it out at its next step and stops, and changes nothing.
export function createAttempt(operationId: string, initial: Date) {
  let current = initial;
  const own = () => ({
    id: operationId,
    status: EmailSendOperationStatus.PROCESSING,
    processingStartedAt: current,
  });
  async function move(data: { result?: SendStage; payloadHash?: string }) {
    const next = new Date(Math.max(Date.now(), current.getTime() + 1));
    const { count } = await prisma.emailSendOperation.updateMany({
      where: own(),
      data: { processingStartedAt: next, ...data },
    });
    if (!count) throw new TakenOverError();
    current = next;
  }
  return {
    startedAt: () => current,
    advance: (stage: SendStage) => move({ result: stage }),
    renew: () => move({}),
    takeOver: (stage: SendStage, payloadHash?: string) =>
      move({ result: stage, ...(payloadHash ? { payloadHash } : {}) }).then(
        () => true,
        (error) => {
          if (error instanceof TakenOverError) return false;
          throw error;
        },
      ),
    /**
     * Removes the row: nothing was sent. A failed delete is tried once more;
     * a row that stays is in stage "copy", which a later attempt takes over.
     */
    release: async () => {
      const remove = () =>
        prisma.emailSendOperation.deleteMany({ where: own() });
      const { count } = await remove().catch(() => remove());
      return count > 0;
    },
    markUncertain: async () =>
      (
        await prisma.emailSendOperation.updateMany({
          where: own(),
          data: { status: EmailSendOperationStatus.UNCERTAIN },
        })
      ).count > 0,
    /** Keeps the row as one that sent nothing, for a later attempt to take over. */
    resetToCopy: async () =>
      (
        await prisma.emailSendOperation.updateMany({
          where: own(),
          data: { result: { stage: "copy" } },
        })
      ).count > 0,
  };
}

/** The provider refusals that prove nothing was sent. */
export function classifyProviderRefusal({
  error,
  provider,
}: {
  error: unknown;
  provider: string;
}): "rate_limit" | "sign_in" | null {
  if (isEmailProviderRateLimitError({ error, provider })) return "rate_limit";
  if (
    classifyEmailAccountProviderIssue({
      error,
      provider: provider as "google" | "microsoft",
    }) ||
    error instanceof MicrosoftAuthExpiredError
  )
    return "sign_in";
  return null;
}

/**
 * Takes the send row for one attempt, or says why this attempt must not send.
 * `found` is the row already read, so the caller decides on what it saw.
 * A row stopped before it sent (stage "copy") is taken over once its lease
 * ran out and takes this attempt's payload; one stopped while sending becomes
 * UNCERTAIN.
 */
export async function claimSendOnce({
  emailAccountId,
  mutationId,
  payloadHash,
  found,
  rejectOtherPayload,
  logger,
}: {
  emailAccountId: string;
  mutationId: string;
  payloadHash: string;
  found: EmailSendOperation | null;
  /** A client's id names one payload; another under it is refused. */
  rejectOtherPayload?: boolean;
  logger: Logger;
}): Promise<
  | { status: "other_payload" }
  | { status: "sent"; operation: EmailSendOperation }
  | { status: "in_progress" }
  | { status: "uncertain" }
  | {
      status: "claimed";
      operationId: string;
      attempt: SendAttempt;
      created: boolean;
    }
> {
  const existing = found
    ? { ...found, created: false }
    : await createEmailSendOperation({
        emailAccountId,
        mutationId,
        payloadHash,
        result: { stage: "copy" },
      });
  if (rejectOtherPayload && existing.payloadHash !== payloadHash)
    return { status: "other_payload" };
  if (existing.status === EmailSendOperationStatus.SENT)
    return { status: "sent", operation: existing };
  if (existing.status === EmailSendOperationStatus.UNCERTAIN)
    return { status: "uncertain" };
  const attempt = createAttempt(existing.id, existing.processingStartedAt);
  if (existing.created)
    return {
      status: "claimed",
      operationId: existing.id,
      attempt,
      created: true,
    };
  if (!isLeaseExpired(existing.processingStartedAt))
    return { status: "in_progress" };
  if (readSendStage(existing.result)?.stage !== "copy") {
    if (!(await attempt.markUncertain())) return { status: "in_progress" };
    logger.warn("Email send processing lease expired");
    return { status: "uncertain" };
  }
  if (!(await attempt.takeOver({ stage: "copy" }, payloadHash)))
    return { status: "in_progress" };
  logger.warn("Took over a send that stopped before it sent");
  return {
    status: "claimed",
    operationId: existing.id,
    attempt,
    created: false,
  };
}

/**
 * Runs the provider send for a claimed row. `beforeSend` moves the row to
 * stage "send" while this attempt still owns it; `onAccepted` records SENT as
 * soon as the provider said yes. Once accepted, nothing reports a failure.
 * The caller releases the row for "not_sent", so it can clear its own state
 * first; "uncertain" has already been recorded.
 */
export async function sendClaimed({
  operationId,
  attempt,
  provider,
  logger,
  send,
}: {
  operationId: string;
  attempt: SendAttempt;
  provider: string;
  logger: Logger;
  send: (hooks: {
    beforeSend: () => Promise<void>;
    onAccepted: (result: SendOnceResult) => Promise<void>;
  }) => Promise<SendOnceResult>;
}): Promise<
  | { status: "sent"; result: SendOnceResult }
  | { status: "not_sent"; error: unknown }
  | { status: "uncertain"; error: unknown }
  | { status: "lost" }
> {
  let stage: "copy" | "send" = "copy";
  let accepted: SendOnceResult | null = null;
  const beforeSend = async () => {
    if (stage === "send") return;
    await attempt.advance({ stage: "send" });
    stage = "send";
  };
  const onAccepted = async (result: SendOnceResult) => {
    accepted = result;
    await recordSent({ operationId, result, logger });
  };
  try {
    const result = await send({ beforeSend, onAccepted });
    const first = accepted as SendOnceResult | null;
    if (!first) await onAccepted(result);
    else if (
      first.messageId !== result.messageId ||
      first.threadId !== result.threadId
    )
      await recordSent({ operationId, result, logger, update: true });
    return { status: "sent", result };
  } catch (error) {
    const sent = accepted as SendOnceResult | null;
    if (sent) {
      logger.error("Email send failed after the provider accepted it", {
        error,
      });
      return { status: "sent", result: sent };
    }
    if (error instanceof TakenOverError) {
      logger.warn("Another attempt took over this send; this one stops");
      return { status: "lost" };
    }
    if (
      stage === "copy" ||
      classifyProviderRefusal({ error, provider }) ||
      isKnownNotSent(error)
    )
      return { status: "not_sent", error };
    logger.error("Email send ended without a known outcome", { error });
    await attempt.markUncertain().catch((markError) => {
      logger.error("Could not mark the email send as uncertain", {
        error: markError,
      });
    });
    return { status: "uncertain", error };
  }
}

// A row marked UNCERTAIN meanwhile becomes SENT too: the provider said yes.
async function recordSent({
  operationId,
  result,
  logger,
  update,
}: {
  operationId: string;
  result: SendOnceResult;
  logger: Logger;
  update?: boolean;
}) {
  try {
    await prisma.emailSendOperation.updateMany({
      where: update
        ? { id: operationId, status: EmailSendOperationStatus.SENT }
        : {
            id: operationId,
            status: {
              in: [
                EmailSendOperationStatus.PROCESSING,
                EmailSendOperationStatus.UNCERTAIN,
              ],
            },
          },
      data: { status: EmailSendOperationStatus.SENT, result },
    });
  } catch (error) {
    logger.error("Could not record that the email was sent", { error });
  }
}
