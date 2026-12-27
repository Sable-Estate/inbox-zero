import { type Host, HostError } from "./host";
import { callData } from "./api";

export type SendPayload = {
  emailAccountId: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  replyToMessageId?: string;
  draftId?: string;
  mutationId: string;
};

export type SendOutcome =
  | { phase: "sent"; alreadySent?: boolean }
  | { phase: "failed"; message: string }
  | { phase: "unclear"; confirmationId: string | null };

// A send that gets no answer in this time is treated as unclear, not as lost.
const SEND_CALL = { timeoutMs: 15_000 };

type SendAnswer = {
  sent?: boolean;
  confirmationId?: string;
  alreadySentAt?: string;
  message?: string;
};

/**
 * One press of Send makes both calls of send_mail. The first sends nothing and
 * returns a confirmationId; the second carries it. Every call of one press
 * shares the mutationId, so a repeat can never send a second mail. After a
 * second call whose answer is lost, `resume` asks again with the same
 * confirmationId instead of starting over.
 */
export async function sendTwoCall(
  host: Host,
  payload: SendPayload,
  resume?: { confirmationId: string | null },
): Promise<SendOutcome> {
  let confirmationId = resume?.confirmationId ?? null;

  if (!confirmationId) {
    try {
      const preview = await callData<SendAnswer>(
        host,
        "send_mail",
        payload,
        SEND_CALL,
      );
      if (preview.sent) return { phase: "sent" };
      if (preview.alreadySentAt) return { phase: "sent", alreadySent: true };
      if (!preview.confirmationId)
        return { phase: "failed", message: preview.message ?? "No preview" };
      confirmationId = preview.confirmationId;
    } catch (error) {
      // Nothing was sent by the first call, so a failure here is plain.
      return { phase: "failed", message: messageOf(error) };
    }
  }

  const confirmed = { ...payload, confirmationId };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const answer = await callData<SendAnswer>(
        host,
        "send_mail",
        confirmed,
        SEND_CALL,
      );
      if (answer.sent) return { phase: "sent" };
      return { phase: "unclear", confirmationId };
    } catch (error) {
      if (error instanceof HostError && error.kind === "closed")
        return { phase: "failed", message: messageOf(error) };
    }
  }
  return { phase: "unclear", confirmationId };
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : "Failed";
}
