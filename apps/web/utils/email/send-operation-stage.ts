import { z } from "zod";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import {
  createSendFromProvider,
  getSendFromMailbox,
} from "@/utils/email/send-from-mailbox";

export const PROCESSING_LEASE_MS = 2 * 60 * 1000;

/**
 * Where a letter sent from another mailbox is, kept in the send row's `result`
 * while it is processing: "copy" until the instant before the provider is
 * asked to send (nothing has left), "send" from then on.
 */
const sendStage = z.object({
  stage: z.enum(["copy", "send"]),
  copyId: z.string().optional(),
  copyEmailAccountId: z.string().optional(),
});

export type SendStage = z.infer<typeof sendStage>;

export function readSendStage(result: unknown): SendStage | null {
  const parsed = sendStage.safeParse(result);
  return parsed.success ? parsed.data : null;
}

export function isLeaseExpired(processingStartedAt: Date, now = Date.now()) {
  return processingStartedAt.getTime() <= now - PROCESSING_LEASE_MS;
}

/** True when a processing row has been silent past the lease while still copying. */
export function isStaleCopy(operation: {
  status: string;
  processingStartedAt: Date;
  result: unknown;
}) {
  return (
    operation.status === EmailSendOperationStatus.PROCESSING &&
    readSendStage(operation.result)?.stage === "copy" &&
    isLeaseExpired(operation.processingStartedAt)
  );
}

/** Removes the copy a stopped attempt left in the other mailbox. */
export async function deleteStoredCopy({
  homeEmailAccountId,
  stage,
  logger,
}: {
  homeEmailAccountId: string;
  stage: SendStage | null;
  logger: Logger;
}) {
  if (!stage?.copyId || !stage.copyEmailAccountId) return;
  const copyId = stage.copyId;
  try {
    // The same ownership check as at send: a mailbox that now belongs to
    // someone else is not touched.
    const mailbox = await getSendFromMailbox({
      homeEmailAccountId,
      sendFromEmailAccountId: stage.copyEmailAccountId,
    });
    const provider = await createSendFromProvider({ mailbox, logger });
    if (!(await provider.deleteDraft(copyId)))
      logger.warn("Could not delete a copy left by a stopped send", {
        copyId,
      });
  } catch {
    logger.warn("Could not delete a copy left by a stopped send", { copyId });
  }
}

/**
 * A row found stale while still copying means nothing was sent: the row is
 * released and the copy deleted, so the letter can be sent again. Returns
 * whether this call released it.
 */
export async function releaseStaleCopyOperation({
  emailAccountId,
  operation,
  logger,
}: {
  emailAccountId: string;
  operation: {
    id: string;
    status: string;
    processingStartedAt: Date;
    result: unknown;
  };
  logger: Logger;
}) {
  if (!isStaleCopy(operation)) return false;
  const released = await prisma.emailSendOperation.deleteMany({
    where: {
      id: operation.id,
      status: EmailSendOperationStatus.PROCESSING,
      processingStartedAt: operation.processingStartedAt,
    },
  });
  if (!released.count) return false;
  await deleteStoredCopy({
    homeEmailAccountId: emailAccountId,
    stage: readSendStage(operation.result),
    logger,
  });
  return true;
}
