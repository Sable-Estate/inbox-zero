import { disconnectCalendarAction } from "@/utils/actions/calendar";
import { disconnectChatReadAction } from "@/utils/actions/chat-read";
import { disconnectDriveAction } from "@/utils/actions/drive";
import { disconnectMcpConnectionAction } from "@/utils/actions/mcp";
import { disconnectChannelAction } from "@/utils/actions/messaging-channels";
import { disconnectStorageAction } from "@/utils/actions/storage";
import type { ConnectionRow } from "@/utils/devices/overview";

type ActionResult =
  | { serverError?: unknown; validationErrors?: unknown }
  | undefined;

// Each action works for one mailbox, so it is bound to the row's own mailbox,
// not the one that is open.
export async function disconnectConnection(row: ConnectionRow) {
  try {
    return isDone(await callAction(row));
  } catch {
    return false;
  }
}

function callAction(row: ConnectionRow): Promise<ActionResult> {
  const mailboxId = row.emailAccountId;
  switch (row.kind) {
    case "calendar":
      return disconnectCalendarAction(mailboxId, { connectionId: row.id });
    case "drive":
      return disconnectDriveAction(mailboxId, { connectionId: row.id });
    case "storage":
      return disconnectStorageAction(mailboxId, {
        provider: row.provider as "dropbox" | "box",
      });
    case "chat":
      return disconnectChatReadAction(mailboxId, {
        provider: row.provider as "SLACK" | "TEAMS",
      });
    case "channel":
      return disconnectChannelAction(mailboxId, { channelId: row.id });
    case "tool":
      return disconnectMcpConnectionAction(mailboxId, {
        connectionId: row.id,
      });
    case "mailbox":
      throw new Error("A mailbox is removed with its own confirmation");
  }
}

function isDone(result: ActionResult) {
  return !result?.serverError && !result?.validationErrors;
}
