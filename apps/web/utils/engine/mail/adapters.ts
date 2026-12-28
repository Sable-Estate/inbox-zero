import { getGmailClientForEmail } from "@/utils/email-account-client";
import { createScopedLogger } from "@/utils/logger";
import { getOutlookClientForEmail } from "@/utils/email-account-client";
import { outlookAdapter } from "@/utils/engine/mail/outlook-adapter";
import { gmailAdapter } from "@/utils/engine/mail/gmail-adapter";
import type { MailEngineSource } from "@/utils/engine/types";
import { createImapParts } from "@/utils/imap/create-provider";
import { imapAdapter } from "@/utils/engine/mail/imap-adapter";
import type { MailAdapter, PassTools } from "@/utils/engine/mail/pass-types";

const logger = createScopedLogger("engine-mail");

export async function openAdapter(
  source: MailEngineSource,
  pass: PassTools,
): Promise<MailAdapter<unknown>> {
  const emailAccountId = pass.emailAccountId;
  if (source === "gmail") {
    const gmail = await getGmailClientForEmail({ emailAccountId, logger });
    return gmailAdapter(pass, gmail) as MailAdapter<unknown>;
  }
  if (source === "imap_mail") {
    const { mailbox } = await createImapParts({ emailAccountId, logger });
    return imapAdapter(pass, mailbox) as MailAdapter<unknown>;
  }
  const client = await getOutlookClientForEmail({ emailAccountId, logger });
  return outlookAdapter(pass, client) as MailAdapter<unknown>;
}
