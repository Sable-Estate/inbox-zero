import { sendMobilePushNotification } from "@/utils/mobile-push";
import type { Logger } from "@/utils/logger";

export type NoticeKind =
  | "needs_confirmation"
  | "sign_in_needed"
  | "check_sent"
  | "gave_up"
  | "mailbox_missing"
  | "daily_limit";

const TEXTS: Record<NoticeKind, string> = {
  needs_confirmation: "Needs your OK again.",
  sign_in_needed: "A mailbox needs to be signed in again.",
  check_sent: "Check your Sent folder: a letter may or may not have left.",
  gave_up: "A run could not be finished.",
  mailbox_missing: "A mailbox it uses is no longer linked.",
  daily_limit: "Today's limit for workflows is reached.",
};

// Only the workflow's name goes out: never a content, an address or a subject.
// The key makes it one notice: per outgoing hash, per run, per mailbox or per day.
export async function sendNotice({
  userId,
  workflowName,
  kind,
  key,
  logger,
}: {
  userId: string;
  workflowName: string;
  kind: NoticeKind;
  key: string;
  logger: Logger;
}) {
  try {
    await sendMobilePushNotification({
      userId,
      deduplicationKey: `workflow:${kind}:${key}`,
      notification: { title: workflowName, body: TEXTS[kind] },
      logger,
    });
  } catch {
    logger.warn("Could not send a workflow notice", { kind });
  }
}
