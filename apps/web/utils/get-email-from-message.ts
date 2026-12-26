import type { ParsedMessage, EmailForLLM } from "@/utils/types";
import type { EmailToContentOptions } from "@/utils/mail";
import { internalDateToDate } from "@/utils/date";
import { emailToContentForAI } from "@/utils/ai/content-sanitizer";
import { readableText } from "@/utils/ai/readable-text";

// Convert a ParsedMessage to an EmailForLLM
export function getEmailForLLM(
  message: ParsedMessage,
  contentOptions?: EmailToContentOptions,
): EmailForLLM {
  return {
    id: message.id,
    from: readableText(message.headers.from),
    to: readableText(message.headers.to),
    replyTo: readableOptional(message.headers["reply-to"]),
    cc: readableOptional(message.headers.cc),
    subject: readableText(message.headers.subject),
    content: emailToContentForAI(message, contentOptions),
    date: internalDateToDate(message.internalDate),
    listUnsubscribe: message.headers["list-unsubscribe"] || undefined,
    attachments: message.attachments?.map((attachment) => ({
      attachmentId: attachment.attachmentId,
      filename: readableText(attachment.filename),
      mimeType: attachment.mimeType,
      size: attachment.size,
    })),
  };
}

function readableOptional(text: string | undefined) {
  return text === undefined ? undefined : readableText(text);
}
