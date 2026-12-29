import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import { redis } from "@/utils/redis";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import { extractEmailAddress } from "@/utils/email";
import type { ScheduledEmail } from "@/generated/prisma/client";
import {
  findScheduledEmail,
  holdEmailForUndo,
} from "@/utils/scheduled-email/service";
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

type StoredConfirmation = {
  bindingHash: string;
  sendId: string;
  createdAt: number;
};
type UsedConfirmation = { mutationId: string; usedAt: number };
/** Which confirmed call of one content stands as its earlier send. */
type SentMarker = UsedConfirmation & { claimId: string };
/** The marker a call replaced, with the life in seconds it had left. */
type ReplacedMarker = { value: string; ttlSeconds: number };

/** The states of an earlier send that mean it went out or is still going out. */
const EARLIER_SEND_STANDS = ["sent", "sending", "held", "scheduled"];

/** An earlier send that has not gone out and goes out on its own once the mailbox is signed in again. */
const EARLIER_SEND_WAITS_FOR_SIGN_IN = "needs_sign_in";

/**
 * Two-call send. Without a confirmationId nothing is sent: the caller gets a
 * preview, an id and the server's send id. With the id, the send runs once, and
 * only if what is being sent is exactly what the preview showed. The used id
 * is kept until it expires, so a repeat gets the send's present state and
 * starts nothing.
 */
export async function confirmOrPreview<T extends object>({
  userId,
  binding,
  confirmationId,
  mutationId,
  preview,
  send,
  describe,
  earlier,
}: {
  userId: string;
  binding: unknown;
  confirmationId?: string;
  mutationId?: string;
  preview: SendPreview;
  send: (mutationId: string) => Promise<T>;
  describe: (mutationId: string) => Promise<{ status: string }>;
  /**
   * What an earlier confirmed call of the same content means for a new
   * preview. The default reads that mail send's present state, so a send that
   * failed, was refused or was cancelled leaves nothing to report, and a send
   * waiting for a sign-in reports that it is still to go out. A caller whose
   * action is not a mail send passes its own test and its own wording.
   */
  earlier?: {
    /** The state that call is still in, or null when nothing stands. */
    standing: (mutationId: string) => Promise<string | null>;
    says: (
      at: string,
      standing: string,
    ) => {
      message: string;
      alreadySentAt?: string;
      alreadySavedAt?: string;
      alreadyQueuedAt?: string;
    };
  };
}): Promise<
  | {
      sent: false;
      confirmationId: string;
      preview: SendPreview;
      message: string;
      alreadySentAt?: string;
      alreadySavedAt?: string;
      alreadyQueuedAt?: string;
    }
  | { sent: true; confirmationId: string; repeat: boolean; result: T | object }
> {
  const bindingHash = createHash("sha256")
    .update(JSON.stringify(binding))
    .digest("hex");

  if (confirmationId) {
    const stored = await redis.get<StoredConfirmation>(
      confirmationKey(userId, confirmationId),
    );
    if (stored && stored.bindingHash === bindingHash) {
      const used: UsedConfirmation = {
        mutationId: mutationId ?? stored.sendId,
        usedAt: Date.now(),
      };
      // SET NX is atomic: of two parallel calls with the same id only one starts the send.
      const claimed = await redis.set(usedKey(userId, confirmationId), used, {
        nx: true,
        ex: SEND_CONFIRMATION_TTL_SECONDS,
      });
      if (claimed) {
        const markerKey = sentMarkerKey(userId, bindingHash);
        const marker: SentMarker = {
          claimId: randomUUID(),
          mutationId: used.mutationId,
          usedAt: used.usedAt,
        };
        const replaced = await claimSentMarker(markerKey, marker);
        try {
          return {
            sent: true,
            confirmationId,
            repeat: false,
            result: await send(used.mutationId),
          };
        } catch (error) {
          // The send did not happen, so it must not be reported as earlier:
          // this call's marker gives way to the one it replaced, and a marker
          // another call wrote in the meantime is left as it is.
          await redis.del(usedKey(userId, confirmationId));
          await revertSentMarker(markerKey, marker, replaced);
          throw error;
        }
      }
      const earlierSend = await redis.get<UsedConfirmation>(
        usedKey(userId, confirmationId),
      );
      return {
        sent: true,
        confirmationId,
        repeat: true,
        result: await describe(earlierSend?.mutationId ?? used.mutationId),
      };
    }
  }

  const id = randomUUID();
  await redis.set(
    confirmationKey(userId, id),
    {
      bindingHash,
      sendId: randomUUID(),
      createdAt: Date.now(),
    } satisfies StoredConfirmation,
    { ex: SEND_CONFIRMATION_TTL_SECONDS },
  );
  // The marker only points at the earlier call: whether it still counts, and
  // what it says, comes from what that call left behind, read now.
  const { standing, says } = earlier ?? {
    standing: async (sendId: string) => {
      const { status } = await describe(sendId);
      return EARLIER_SEND_STANDS.includes(status) ||
        status === EARLIER_SEND_WAITS_FOR_SIGN_IN
        ? status
        : null;
    },
    says: (at: string, state: string) =>
      state === EARLIER_SEND_WAITS_FOR_SIGN_IN
        ? {
            alreadyQueuedAt: at,
            message: `An earlier send of this exact email is waiting to go out: the mailbox needs to be signed in again, and it was started at ${at}. Tell the user. It goes out on its own once they are signed in, so do not send it again.`,
          }
        : {
            alreadySentAt: at,
            message: `This exact email was already sent at ${at}. Tell the user, and send it again only if they ask for that.`,
          },
  };
  const marker = await redis.get<SentMarker>(
    sentMarkerKey(userId, bindingHash),
  );
  const state = marker ? await standing(marker.mutationId) : null;
  const note =
    marker && state
      ? says(new Date(marker.usedAt).toISOString(), state)
      : undefined;
  return {
    sent: false,
    confirmationId: id,
    preview,
    ...note,
    message: [
      confirmationId
        ? "Nothing was sent: the confirmation expired or the email changed."
        : "Nothing was sent.",
      note?.message ?? "",
      "Show this to the user and ask once. If they agree, call this tool again with the same content and this confirmationId.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export function firstLines(text: string) {
  return text.split("\n").slice(0, PREVIEW_BODY_LINES).join("\n").slice(0, 500);
}

function confirmationKey(userId: string, id: string) {
  return `mcp-send-confirmation:${userId}:${id}`;
}

function usedKey(userId: string, id: string) {
  return `mcp-send-used:${userId}:${id}`;
}

function sentMarkerKey(userId: string, bindingHash: string) {
  return `mcp-send-marker:${userId}:${bindingHash}`;
}

/** Writes this call's marker and returns the one it replaced, in one step. */
async function claimSentMarker(key: string, marker: SentMarker) {
  const [previous, seconds] = await redis.eval<
    string[],
    [SentMarker | "", number]
  >(
    CLAIM_SENT_MARKER_SCRIPT,
    [key],
    [JSON.stringify(marker), SEND_CONFIRMATION_TTL_SECONDS.toString()],
  );
  // The client JSON-parses the script's reply, so the replaced marker arrives
  // as an object; stringifying it again gives back the exact stored bytes the
  // revert compares and restores.
  return previous
    ? { value: JSON.stringify(previous), ttlSeconds: seconds }
    : null;
}

/** Takes this call's marker back, and only while the marker is still its own. */
async function revertSentMarker(
  key: string,
  marker: SentMarker,
  replaced: ReplacedMarker | null,
) {
  await redis.eval<string[], number>(
    REVERT_SENT_MARKER_SCRIPT,
    [key],
    [
      JSON.stringify(marker),
      replaced?.value ?? "",
      (replaced?.ttlSeconds ?? 0).toString(),
    ],
  );
}

// The marker is one key per content, so both of its writes have to be one step:
// a revert must not touch a marker another call wrote in between, and it must
// not leave an earlier send's marker living longer than it would have.
const CLAIM_SENT_MARKER_SCRIPT = `
-- op: claim-sent-marker
local previous = redis.call("GET", KEYS[1])
local seconds = redis.call("TTL", KEYS[1])
redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[2]))
if previous == false then return { "", "0" } end
return { previous, tostring(seconds) }
`.trim();

const REVERT_SENT_MARKER_SCRIPT = `
-- op: revert-sent-marker
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == "" or tonumber(ARGV[3]) <= 0 then
  redis.call("DEL", KEYS[1])
else
  redis.call("SET", KEYS[1], ARGV[2], "EX", tonumber(ARGV[3]))
end
return 1
`.trim();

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
  return describeRow({ row, emailAccountId, provider, email, logger });
}

/** The present state of an earlier send, looked up by its send id. Starts nothing. */
export async function describeHeldSend({
  emailAccountId,
  provider,
  mutationId,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  mutationId: string;
  logger: Logger;
}) {
  const row = await findScheduledEmail(emailAccountId, mutationId);
  // The first call claimed the id but has not stored the send yet.
  if (!row)
    return {
      scheduledEmailId: null,
      sendsAt: null,
      remindAt: null,
      id: null,
      sendAt: null,
      status: "sending" as const,
      message: "The send is being started now. Nothing is sent again.",
    };
  const parsed = scheduleEmailBody.safeParse(row.payload);
  return describeRow({
    row,
    emailAccountId,
    provider,
    email: parsed.success ? parsed.data.email : null,
    logger,
  });
}

async function describeRow({
  row,
  emailAccountId,
  provider,
  email,
  logger,
}: {
  row: ScheduledEmail;
  emailAccountId: string;
  provider: string;
  email: z.infer<typeof scheduleEmailBody>["email"] | null;
  logger: Logger;
}) {
  // One shape for every send tool and every answer of it. `id` and `sendAt`
  // are the names apps read before `scheduledEmailId` and `sendsAt` existed.
  const base = {
    scheduledEmailId: row.id,
    sendsAt: row.sendAt.toISOString(),
    remindAt: row.remindAt?.toISOString() ?? null,
    id: row.id,
    sendAt: row.sendAt.toISOString(),
  };
  if (row.status === "SENT") return { ...base, status: "sent" as const };
  if (row.status === "CANCELLED")
    return { ...base, status: "cancelled" as const };
  if (row.status === "FAILED")
    return {
      ...base,
      status: "failed" as const,
      message: row.error ?? "The email was not sent.",
    };
  if (row.status === "PROCESSING")
    return {
      ...base,
      status: "sending" as const,
      message: "The email is being sent now and can no longer be cancelled.",
    };
  if (row.status === "BLOCKED_AUTH")
    return {
      ...base,
      status: "needs_sign_in" as const,
      message:
        "The mailbox needs to be signed in again. Nothing is sent until then.",
    };
  if (row.status === "UNCERTAIN") {
    const found = email
      ? await foundInSent({
          emailAccountId,
          provider,
          email,
          since: row.createdAt,
          logger,
        })
      : false;
    return {
      ...base,
      status: found ? ("sent" as const) : ("uncertain" as const),
      message: found
        ? "The email was found in Sent. It was not sent again."
        : "It could not be decided whether this email was sent. Check Sent before sending again.",
    };
  }
  if (!row.heldForUndo) return { ...base, status: "scheduled" as const };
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
    const emailProvider = await createMcpEmailProvider({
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
