import { NextResponse } from "next/server";
import { z } from "zod";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import type { EmailSendOperation } from "@/generated/prisma/client";
import { withEmailProvider } from "@/utils/middleware";
import { forwardMessage } from "@/utils/email/forward-message";
import { durableEmailSendBody } from "@/utils/email/durable-email-send.validation";
import { MAIL_MUTATION_RETRY_WINDOW_MS } from "@/utils/email/send-operation-policy";
import { PROCESSING_LEASE_MS } from "@/utils/email/send-operation-stage";
import {
  claimSendOnce,
  classifyProviderRefusal,
  findEmailSendOperation,
  hashSendPayload,
  type SendOnceResult,
  sendClaimed,
} from "@/utils/email/send-once";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const bodySchema = z
  .object({
    messageId: z.string().trim().min(1),
    to: z.string().trim().min(1),
    cc: z.string().nullish(),
    bcc: z.string().nullish(),
    content: z.string().nullish(),
    mutationId: durableEmailSendBody.shape.mutationId.optional(),
    queuedAt: durableEmailSendBody.shape.queuedAt.optional(),
  })
  .refine(
    (body) => (body.mutationId === undefined) === (body.queuedAt === undefined),
    "mutationId and queuedAt are sent together or not at all",
  );

export type ForwardMessageResponse = {
  success: true;
  threadId: string;
};

export type DurableForwardMessageResponse =
  | { status: "applied" | "already_applied"; result: SendOnceResult }
  | { status: "rejected"; error: string }
  | { status: "uncertain" | "retry" | "blocked_auth" };

const IN_PROGRESS_MESSAGE =
  "This email is already being forwarded. Check your Sent folder in a moment.";
const UNCERTAIN_MESSAGE =
  "This email may already have been forwarded. Check your Sent folder before you forward it again.";

/**
 * REST equivalent of the assistant's forward action for clients that cannot
 * call server actions. Unlike `POST /api/messages/send` this re-fetches the
 * original attachments and builds the forwarded subject and quoted body
 * server-side, so the caller only supplies recipients and an optional comment.
 *
 * Each forward is recorded, so a repeated request sends nothing again. With a
 * `mutationId` the answer has the forms of the durable send; without one the
 * request's fields name the record.
 */
export const POST = withEmailProvider("messages/forward", async (request) => {
  const { mutationId, queuedAt, ...body } = bodySchema.parse(
    await request.json(),
  );
  const fields = {
    messageId: body.messageId,
    to: body.to,
    cc: body.cc || null,
    bcc: body.bcc || null,
    content: body.content || null,
  };
  const forward = {
    emailAccountId: request.auth.emailAccountId,
    emailProvider: request.emailProvider,
    fields,
    payloadHash: hashSendPayload({ kind: "forward", ...fields }),
    logger: request.logger,
  };

  if (mutationId !== undefined && queuedAt !== undefined) {
    return NextResponse.json(
      await forwardWithMutationId({
        ...forward,
        mutationId,
        queuedAt,
        logger: request.logger.with({ mutationId }),
      }),
    );
  }

  const threadId = await forwardWithoutMutationId(forward);
  return NextResponse.json({
    success: true,
    threadId,
  } satisfies ForwardMessageResponse);
});

type Forward = {
  emailAccountId: string;
  emailProvider: EmailProvider;
  fields: {
    messageId: string;
    to: string;
    cc: string | null;
    bcc: string | null;
    content: string | null;
  };
  payloadHash: string;
  logger: Logger;
};

async function forwardWithMutationId({
  mutationId,
  queuedAt,
  ...forward
}: Forward & {
  mutationId: string;
  queuedAt: number;
}): Promise<DurableForwardMessageResponse> {
  const found = await findEmailSendOperation(
    forward.emailAccountId,
    mutationId,
  );
  if (!found && queuedAt < Date.now() - MAIL_MUTATION_RETRY_WINDOW_MS)
    return {
      status: "rejected",
      error: "Queued email is too old to send safely",
    };
  const claim = await claimSendOnce({
    emailAccountId: forward.emailAccountId,
    mutationId,
    payloadHash: forward.payloadHash,
    found,
    rejectOtherPayload: true,
    logger: forward.logger,
  });
  switch (claim.status) {
    case "other_payload":
      return { status: "rejected", error: "Mutation ID was reused" };
    case "sent":
      return {
        status: "already_applied",
        result: readRecordedResult(claim.operation),
      };
    case "in_progress":
      return { status: "retry" };
    case "uncertain":
      return { status: "uncertain" };
  }

  const outcome = await sendForward({ ...forward, claim });
  switch (outcome.status) {
    case "sent":
      return { status: "applied", result: outcome.result };
    case "lost":
      return { status: "retry" };
    case "uncertain":
      return { status: "uncertain" };
  }
  await claim.attempt.release();
  const refusal = classifyProviderRefusal({
    error: outcome.error,
    provider: forward.emailProvider.name,
  });
  if (refusal === "rate_limit") return { status: "retry" };
  if (refusal === "sign_in") return { status: "blocked_auth" };
  return {
    status: "rejected",
    error:
      outcome.error instanceof SafeError
        ? (outcome.error.safeMessage ?? outcome.error.message)
        : "Could not forward the email. Nothing was sent.",
  };
}

/** Returns the thread of the forwarded message, or throws. */
async function forwardWithoutMutationId(forward: Forward) {
  const mutationId = `forward:${forward.payloadHash}`;
  let found = await findEmailSendOperation(forward.emailAccountId, mutationId);
  if (found?.status === EmailSendOperationStatus.SENT) {
    // A client's own retry gets the first answer; a later request is a
    // deliberate second forward. The earlier record stays under its own name.
    if (found.updatedAt.getTime() > Date.now() - PROCESSING_LEASE_MS)
      return readRecordedResult(found).threadId;
    await prisma.emailSendOperation.updateMany({
      where: {
        id: found.id,
        clientMutationId: mutationId,
        status: EmailSendOperationStatus.SENT,
      },
      data: { clientMutationId: `${mutationId}:${found.id}` },
    });
    found = null;
  }

  const claim = await claimSendOnce({
    emailAccountId: forward.emailAccountId,
    mutationId,
    payloadHash: forward.payloadHash,
    found,
    logger: forward.logger,
  });
  switch (claim.status) {
    case "other_payload":
    case "in_progress":
      throw new SafeError(IN_PROGRESS_MESSAGE, 409);
    case "uncertain":
      throw new SafeError(UNCERTAIN_MESSAGE, 409);
    case "sent":
      return readRecordedResult(claim.operation).threadId;
  }

  const outcome = await sendForward({ ...forward, claim });
  switch (outcome.status) {
    case "sent":
      return outcome.result.threadId;
    case "lost":
      throw new SafeError(IN_PROGRESS_MESSAGE, 409);
    case "uncertain":
      throw new SafeError(UNCERTAIN_MESSAGE, 409);
  }
  await claim.attempt.release();
  throw outcome.error;
}

// The source message is read only once this request owns the record, so a
// repeat is answered even after that message was moved or deleted.
function sendForward({
  claim,
  emailAccountId,
  emailProvider,
  fields,
  logger,
}: Forward & {
  claim: Extract<
    Awaited<ReturnType<typeof claimSendOnce>>,
    { status: "claimed" }
  >;
}) {
  return sendClaimed({
    operationId: claim.operationId,
    attempt: claim.attempt,
    provider: emailProvider.name,
    logger,
    send: async ({ beforeSend, onAccepted }) => {
      const message = await emailProvider.getMessage(fields.messageId);
      const threadId = message.threadId ?? "";
      const sent = await forwardMessage({
        emailProvider,
        emailAccountId,
        message,
        to: fields.to,
        cc: fields.cc,
        bcc: fields.bcc,
        content: fields.content,
        logger,
        beforeSend,
        onAccepted: (result) =>
          onAccepted({ messageId: result?.messageId ?? "", threadId }),
      });
      return { messageId: sent?.messageId ?? "", threadId };
    },
  });
}

function readRecordedResult(operation: EmailSendOperation): SendOnceResult {
  const parsed = z
    .object({ messageId: z.string(), threadId: z.string() })
    .safeParse(operation.result);
  return parsed.success ? parsed.data : { messageId: "", threadId: "" };
}
