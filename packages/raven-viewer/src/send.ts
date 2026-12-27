import { callData, ToolRefused } from "./api";
import type { Host } from "./host";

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
  | { phase: "unclear"; confirmationId: string | null; message?: string };

type SendAnswer = {
  sent?: boolean;
  status?: string;
  confirmationId?: string;
  alreadySentAt?: string;
  alreadyQueuedAt?: string;
  message?: string;
};

// A send that gets no answer in this time is treated as unclear, not as lost.
const SEND_CALL = { timeoutMs: 15_000 };
// A confirmation that ran out is replaced once; a mutationId keeps that safe.
const NEW_CONFIRMATIONS = 1;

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
  // A resume follows a call whose answer is not known, so no later answer can
  // say that nothing was sent.
  const unanswered = Boolean(resume);
  if (resume?.confirmationId)
    return confirm(
      host,
      payload,
      resume.confirmationId,
      NEW_CONFIRMATIONS,
      unanswered,
    );

  let preview: SendAnswer;
  try {
    preview = await callData<SendAnswer>(host, "send_mail", payload, SEND_CALL);
  } catch (error) {
    // The first call of a new press sends nothing, so a failure there is plain.
    return unanswered
      ? { phase: "unclear", confirmationId: null, message: messageOf(error) }
      : { phase: "failed", message: messageOf(error) };
  }
  const early = earlierSend(preview);
  if (early) return early;
  if (preview.sent) return outcomeOf(preview);
  if (!preview.confirmationId)
    return unanswered
      ? { phase: "unclear", confirmationId: null, message: preview.message }
      : { phase: "failed", message: preview.message ?? "No preview" };
  return confirm(
    host,
    payload,
    preview.confirmationId,
    NEW_CONFIRMATIONS,
    unanswered,
  );
}

async function confirm(
  host: Host,
  payload: SendPayload,
  confirmationId: string,
  newConfirmations: number,
  earlierUnanswered: boolean,
): Promise<SendOutcome> {
  const confirmed = { ...payload, confirmationId };
  let unanswered = earlierUnanswered;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let answer: SendAnswer;
    try {
      answer = await callData<SendAnswer>(
        host,
        "send_mail",
        confirmed,
        SEND_CALL,
      );
    } catch (error) {
      // A clear refusal says that call sent nothing, but an earlier call whose
      // answer is missing may have sent the mail. Anything else (no answer, a
      // closed channel, an unreadable answer) can hide a send.
      if (error instanceof ToolRefused && !unanswered)
        return { phase: "failed", message: messageOf(error) };
      unanswered = true;
      continue;
    }
    if (answer.sent) return outcomeOf(answer);
    const early = earlierSend(answer);
    if (early) return early;
    // The confirmation ran out or the mail changed: this call sent nothing, and
    // the same mutationId makes one more confirmation safe.
    if (answer.confirmationId && newConfirmations > 0)
      return confirm(
        host,
        payload,
        answer.confirmationId,
        newConfirmations - 1,
        unanswered,
      );
    return unanswered
      ? { phase: "unclear", confirmationId, message: answer.message }
      : { phase: "failed", message: answer.message ?? "Nothing was sent" };
  }
  return { phase: "unclear", confirmationId };
}

/** What the server says about an earlier send of exactly this mail. */
function earlierSend(answer: SendAnswer): SendOutcome | null {
  if (answer.alreadySentAt) return { phase: "sent", alreadySent: true };
  if (answer.alreadyQueuedAt)
    return {
      phase: "unclear",
      confirmationId: null,
      message: answer.message,
    };
  return null;
}

/** `sent: true` still carries the state of the send; only a state that went out counts as Sent. */
function outcomeOf(answer: SendAnswer): SendOutcome {
  const status = answer.status;
  if (!status || ["sent", "sending", "held", "scheduled"].includes(status))
    return { phase: "sent" };
  if (status === "failed" || status === "cancelled")
    return { phase: "failed", message: answer.message ?? "Nothing was sent" };
  return {
    phase: "unclear",
    confirmationId: answer.confirmationId ?? null,
    message: answer.message,
  };
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : "Failed";
}
