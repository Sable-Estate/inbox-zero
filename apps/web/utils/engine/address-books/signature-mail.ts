import {
  withLocalMailSyncBudget,
  gmailMailSyncCosts,
} from "@/utils/email/local-mail-sync-budget";
import { createScopedLogger } from "@/utils/logger";
import {
  getGmailClientForEmail,
  getOutlookClientForEmail,
} from "@/utils/email-account-client";
import { parseMessage } from "@/utils/gmail/message";
import type { MessageWithPayload } from "@/utils/types";
import type { MailText } from "@/utils/engine/address-books/signature";

const logger = createScopedLogger("engine-signatures");

export type MailBody = MailText & {
  // Mail of a mailing list is never read for a signature.
  list: boolean;
  // The address the message was sent from, when the mail names it.
  from?: string;
};

export type ReadMailBody = (
  connection: { id: string; source: string; sourceRowId: string },
  itemId: string,
) => Promise<MailBody | null>;

// One message, once: the body is read to look for an address and kept nowhere.
export const readMailBody: ReadMailBody = async (connection, itemId) => {
  if (connection.source === "gmail") {
    const gmail = await getGmailClientForEmail({
      emailAccountId: connection.sourceRowId,
      logger,
    });
    const { data } = await withLocalMailSyncBudget(
      {
        emailAccountId: connection.sourceRowId,
        provider: "google",
        priority: "backfill",
        cost: gmailMailSyncCosts.message,
      },
      (signal) =>
        gmail.users.messages.get(
          { userId: "me", id: itemId, format: "full" },
          { signal, retry: false, timeout: 30_000 },
        ),
    );
    const headers = new Set(
      (data.payload?.headers ?? []).map((h) => (h.name ?? "").toLowerCase()),
    );
    const fromHeader = data.payload?.headers?.find(
      (h) => (h.name ?? "").toLowerCase() === "from",
    )?.value;
    const parsed = parseMessage(data as MessageWithPayload);
    return {
      html: parsed.textHtml,
      text: parsed.textPlain,
      list: headers.has("list-id") || headers.has("list-unsubscribe"),
      reply: headers.has("in-reply-to") || headers.has("references"),
      from: addressOf(fromHeader),
    };
  }
  const client = await getOutlookClientForEmail({
    emailAccountId: connection.sourceRowId,
    logger,
  });
  const message = await withLocalMailSyncBudget(
    {
      emailAccountId: connection.sourceRowId,
      provider: "microsoft",
      priority: "backfill",
      cost: 1,
    },
    (signal) =>
      client
        .getClient()
        .api(`/me/messages/${encodeURIComponent(itemId)}`)
        .header("Prefer", 'IdType="ImmutableId"')
        .select("uniqueBody,body,internetMessageHeaders,from")
        .options({ signal })
        .get() as Promise<{
        uniqueBody?: { contentType?: string; content?: string } | null;
        body?: { contentType?: string; content?: string } | null;
        internetMessageHeaders?: { name?: string }[] | null;
        from?: { emailAddress?: { address?: string } | null } | null;
      }>,
  );
  // What Outlook calls the unique body is what this message adds to the thread.
  const body = message.uniqueBody?.content ? message.uniqueBody : message.body;
  const names = new Set(
    (message.internetMessageHeaders ?? []).map((h) =>
      (h.name ?? "").toLowerCase(),
    ),
  );
  return {
    html: body?.contentType === "html" ? body.content : undefined,
    text: body?.contentType === "text" ? body.content : undefined,
    list: names.has("list-id") || names.has("list-unsubscribe"),
    reply: names.has("in-reply-to") || names.has("references"),
    from: addressOf(message.from?.emailAddress?.address),
  };
};

// "Name <a@b.c>" or "a@b.c" to the bare address.
function addressOf(value: string | null | undefined): string | undefined {
  if (!value) return;
  const angle = value.match(/<([^<>\s]+@[^<>\s]+)>/);
  const bare = angle?.[1] ?? value.trim();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(bare) ? bare : undefined;
}
