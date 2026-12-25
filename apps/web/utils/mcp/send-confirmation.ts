import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import { redis } from "@/utils/redis";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";
import { createEmailProvider } from "@/utils/email/provider";
import { extractEmailAddress } from "@/utils/email";
import { holdEmailForUndo } from "@/utils/scheduled-email/service";
import { UNDO_SEND_DELAY_MS } from "@/utils/scheduled-email/undo-window";
import type { Logger } from "@/utils/logger";

export const SEND_CONFIRMATION_TTL_SECONDS = 15 * 60;

export const NO_SEND_PERMISSION_MESSAGE =
  "This app is not allowed to send email; allow sending for this app in your settings and try again.";

const PREVIEW_BODY_LINES = 5;

export type SendPreview = {
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  firstLines: string;
  attachments: string[];
  sendTime: string;
};

type StoredConfirmation = { userId: string; bindingHash: string };

/**
 * Two-call send. Without a confirmationId nothing is sent: the caller gets a
 * preview and a one-time id. With the id, the send runs only if what is being
 * sent is exactly what the preview showed; otherwise a fresh preview comes
 * back and nothing is sent.
 */
export async function confirmOrPreview<T>({
  userId,
  binding,
  confirmationId,
  preview,
  send,
}: {
  userId: string;
  binding: unknown;
  confirmationId?: string;
  preview: SendPreview;
  send: (confirmationId: string) => Promise<T>;
}): Promise<
  | {
      sent: false;
      confirmationId: string;
      preview: SendPreview;
      message: string;
    }
  | { sent: true; confirmationId: string; result: T }
> {
  const bindingHash = createHash("sha256")
    .update(JSON.stringify(binding))
    .digest("hex");

  if (confirmationId) {
    // GETDEL is atomic: of two parallel calls with the same id only one gets it.
    const stored = await redis.getdel<StoredConfirmation>(
      confirmationKey(confirmationId),
    );
    if (
      stored &&
      stored.userId === userId &&
      stored.bindingHash === bindingHash
    ) {
      return {
        sent: true,
        confirmationId,
        result: await send(confirmationId),
      };
    }
  }

  const id = randomUUID();
  await redis.set(
    confirmationKey(id),
    { userId, bindingHash } satisfies StoredConfirmation,
    { ex: SEND_CONFIRMATION_TTL_SECONDS },
  );
  return {
    sent: false,
    confirmationId: id,
    preview,
    message: confirmationId
      ? "Nothing was sent: the confirmation was used, expired or the email changed. Show this new preview to the user and ask once."
      : "Nothing was sent. Show this to the user and ask once. If they agree, call this tool again with the same content and this confirmationId.",
  };
}

export function firstLines(text: string) {
  return text.split("\n").slice(0, PREVIEW_BODY_LINES).join("\n").slice(0, 500);
}

function confirmationKey(id: string) {
  return `mcp-send-confirmation:${id}`;
}

/**
 * Holds an AI send for the short undo window, keyed by account and mutation id
 * so a retry returns the first result. A draft id in the email sends the draft
 * itself, attachments included. When an earlier attempt's answer was lost, the
 * Sent folder is checked before anything could be sent again.
 */
export async function holdAiSend({
  emailAccountId,
  provider,
  mutationId,
  threadId,
  messageIds,
  email,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  mutationId: string;
  threadId: string | null;
  messageIds: string[];
  email: z.infer<typeof scheduleEmailBody>["email"];
  logger: Logger;
}) {
  const row = await holdEmailForUndo({
    emailAccountId,
    input: scheduleEmailBody.parse({
      clientMutationId: mutationId,
      threadId,
      messageIds,
      email,
      sendAt: null,
      remindAt: null,
    }),
    sendAt: new Date(Date.now() + UNDO_SEND_DELAY_MS),
    logger,
  });
  const base = { scheduledEmailId: row.id, sendsAt: row.sendAt.toISOString() };
  if (row.status === "SENT") return { ...base, status: "sent" as const };
  if (row.status === "CANCELLED")
    return { ...base, status: "cancelled" as const };
  if (row.status === "FAILED")
    return {
      ...base,
      status: "failed" as const,
      message: row.error ?? "The email was not sent.",
    };
  if (row.status === "UNCERTAIN") {
    const found = await foundInSent({
      emailAccountId,
      provider,
      email,
      since: row.createdAt,
      logger,
    });
    return {
      ...base,
      status: found ? ("sent" as const) : ("uncertain" as const),
      message: found
        ? "The email was found in Sent. It was not sent again."
        : "It could not be decided whether this email was sent. Check Sent before sending again.",
    };
  }
  return {
    ...base,
    status: "held" as const,
    message: `The email goes out in ${UNDO_SEND_DELAY_MS / 1000} seconds. To undo it before then, call cancel_scheduled_email with this scheduledEmailId.`,
  };
}

async function foundInSent({
  emailAccountId,
  provider,
  email,
  since,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  email: { to: string; subject?: string | null };
  since: Date;
  logger: Logger;
}) {
  try {
    const emailProvider = await createEmailProvider({
      emailAccountId,
      provider,
      logger,
    });
    const sent = await emailProvider.getSentMessages(25);
    const to = extractEmailAddress(email.to.split(",")[0] ?? "").toLowerCase();
    return sent.some(
      (message) =>
        message.subject === (email.subject ?? "") &&
        new Date(message.date).getTime() >= since.getTime() &&
        (message.headers.to ?? "").toLowerCase().includes(to),
    );
  } catch (error) {
    logger.warn("Could not check Sent for an earlier send", { error });
    return false;
  }
}
