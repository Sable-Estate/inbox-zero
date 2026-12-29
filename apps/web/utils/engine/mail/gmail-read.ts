import type { gmail_v1 } from "@googleapis/gmail";
import {
  gmailMailSyncCosts,
  withLocalMailSyncBudget,
} from "@/utils/email/local-mail-sync-budget";
import { extractErrorInfo } from "@/utils/gmail/retry";
import {
  isNetworkError,
  MAX_NETWORK_STREAK,
  type MailRead,
} from "@/utils/engine/mail/pass-types";

export const MESSAGES_PER_RESERVATION = 10;
const PART_DEPTH = 5;

// Names, types, headers, sizes and attachment ids of the parts; never `data`,
// the snippet or the raw message.
const PART_FIELDS = "partId,mimeType,filename,headers,body(size,attachmentId)";
export const MESSAGE_FIELDS = `id,threadId,historyId,internalDate,labelIds,sizeEstimate,payload(${nestedParts(PART_DEPTH)})`;

function nestedParts(depth: number): string {
  return depth <= 1
    ? PART_FIELDS
    : `${PART_FIELDS},parts(${nestedParts(depth - 1)})`;
}

// One reservation for up to MESSAGES_PER_RESERVATION messages, read one by one.
export async function readGmailMessages({
  gmail,
  emailAccountId,
  ids,
  priority,
}: {
  gmail: gmail_v1.Gmail;
  emailAccountId: string;
  ids: string[];
  priority: "current" | "backfill";
}): Promise<MailRead<gmail_v1.Schema$Message>[]> {
  if (ids.length === 0) return [];
  return await withLocalMailSyncBudget(
    {
      emailAccountId,
      provider: "google",
      priority,
      cost: ids.length * gmailMailSyncCosts.message,
    },
    async (signal) => {
      const reads: MailRead<gmail_v1.Schema$Message>[] = [];
      let streak = 0;
      for (const id of ids) {
        if (streak >= MAX_NETWORK_STREAK) break;
        try {
          const { data } = await gmail.users.messages.get(
            { userId: "me", id, format: "full", fields: MESSAGE_FIELDS },
            { signal, retry: false, timeout: 30_000 },
          );
          streak = 0;
          if (data.id !== id)
            reads.push({
              id,
              gone: false,
              failed: { error: new Error("Gmail returned another message") },
            });
          else reads.push({ id, gone: false, message: data });
        } catch (error) {
          const status = extractErrorInfo(error).status;
          if (status === 404) reads.push({ id, gone: true });
          // Only this message is at fault; the others are still read.
          else if (status === 400 || (status !== undefined && status >= 500))
            reads.push({ id, gone: false, failed: { status, error } });
          else if (isNetworkError(error, status)) {
            streak++;
            reads.push({
              id,
              gone: false,
              failed: { network: true, error },
            });
          } else throw error;
        }
      }
      return reads;
    },
  );
}

// The person's own labels by id; system labels are not words worth searching.
export async function readUserLabelNames({
  gmail,
  emailAccountId,
  priority,
}: {
  gmail: gmail_v1.Gmail;
  emailAccountId: string;
  priority: "current" | "backfill";
}) {
  const { data } = await withLocalMailSyncBudget(
    {
      emailAccountId,
      provider: "google",
      priority,
      cost: gmailMailSyncCosts.profile,
    },
    (signal) =>
      gmail.users.labels.list(
        { userId: "me", fields: "labels(id,name,type)" },
        { signal, retry: false, timeout: 30_000 },
      ),
  );
  const names = new Map<string, string>();
  for (const label of data.labels ?? []) {
    if (label.type === "user" && label.id && label.name) {
      names.set(label.id, label.name);
    }
  }
  return names;
}
