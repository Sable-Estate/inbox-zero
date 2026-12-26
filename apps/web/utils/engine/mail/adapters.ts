import { getGmailClientForEmail } from "@/utils/email-account-client";
import { createScopedLogger } from "@/utils/logger";
import { getOutlookClientForEmail } from "@/utils/email-account-client";
import { outlookAdapter } from "@/utils/engine/mail/outlook-adapter";
import { gmailAdapter } from "@/utils/engine/mail/gmail-adapter";
import type { MailAdapter, PassTools } from "@/utils/engine/mail/pass-types";

const logger = createScopedLogger("engine-mail");

export async function openAdapter(
  source: "gmail" | "microsoft_mail",
  pass: PassTools,
): Promise<MailAdapter<unknown>> {
  const emailAccountId = pass.emailAccountId;
  if (source === "gmail") {
    const gmail = await getGmailClientForEmail({ emailAccountId, logger });
    return gmailAdapter(pass, gmail) as MailAdapter<unknown>;
  }
  const client = await getOutlookClientForEmail({ emailAccountId, logger });
  return outlookAdapter(pass, client) as MailAdapter<unknown>;
}
