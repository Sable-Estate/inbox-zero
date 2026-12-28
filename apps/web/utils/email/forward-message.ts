import type { EmailProvider } from "@/utils/email/types";
import type { ParsedMessage } from "@/utils/types";
import { getFormattedSenderAddress } from "@/utils/email/get-formatted-sender-address";
import { sendWithOpenTracking } from "@/utils/email/sent-message-open/tracked-send.server";
import type { Logger } from "@/utils/logger";

/**
 * Forwards an existing message, re-fetching its attachments and building the
 * forwarded subject and quoted body from the original.
 *
 * Resolves the account's own from address so the forward goes out with the
 * user's display name and send-as alias rather than the raw account address.
 */
export async function forwardMessage({
  emailProvider,
  emailAccountId,
  message,
  to,
  cc,
  bcc,
  content,
  logger,
  resolveMessageId,
  beforeSend,
  onAccepted,
}: {
  emailProvider: EmailProvider;
  emailAccountId: string;
  message: ParsedMessage;
  to: string;
  cc?: string | null;
  bcc?: string | null;
  content?: string | null;
  logger: Logger;
  resolveMessageId?: () => Promise<string | null | undefined>;
  beforeSend?: () => Promise<void>;
  onAccepted?: (result: { messageId?: string | null }) => Promise<void>;
}) {
  const from = await getFormattedSenderAddress({ emailAccountId });

  return sendWithOpenTracking({
    emailAccountId,
    threadId: message.threadId,
    logger,
    resolveMessageId,
    beforeSend,
    onAccepted,
    send: (finishHtml, accepted) =>
      emailProvider.forwardEmail(message, {
        to,
        cc: cc || undefined,
        bcc: bcc || undefined,
        content: content || undefined,
        from: from || undefined,
        finishHtml,
        onAccepted: accepted,
      }),
  });
}
