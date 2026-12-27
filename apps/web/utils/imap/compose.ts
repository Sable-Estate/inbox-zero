import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import type Mail from "nodemailer/lib/mailer";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { buildThreadingHeaders } from "@/utils/email/threading";
import { redirectToEmailTestSink } from "@/utils/email/test-sink";
import { convertOutgoingEmailHtmlToText } from "@/utils/mail";
import { BRAND_NAME } from "@/utils/branding";

export type ComposeInput = {
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  replyTo?: string;
  subject: string;
  messageHtml: string;
  messageText?: string;
  attachments?: Mail.Attachment[];
  inReplyTo?: { headerMessageId: string; references?: string };
  /** Keeps the id when a draft is saved again. */
  messageId?: string;
  isDraft?: boolean;
};

export type ComposedMail = {
  messageId: string;
  /** What goes over SMTP: no Bcc header. */
  forSending: Buffer;
  /** What is stored in Sent or Drafts: keeps Bcc. */
  forStoring: Buffer;
  envelope: { from: string; to: string[] };
};

export async function composeMail(input: ComposeInput): Promise<ComposedMail> {
  const messageId = input.messageId ?? newMessageId(input.from);
  let text = input.messageText;
  if (text === undefined) {
    try {
      text = convertOutgoingEmailHtmlToText(input.messageHtml);
    } catch {
      text = input.messageHtml.replace(/<[^>]+>/g, " ").trim();
    }
  }
  const options: Mail.Options = {
    from: input.from,
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    replyTo: input.replyTo,
    subject: input.subject,
    messageId,
    alternatives: [
      { contentType: "text/plain; charset=UTF-8", content: text },
      { contentType: "text/html; charset=UTF-8", content: input.messageHtml },
    ],
    attachments: input.attachments,
    ...(input.inReplyTo
      ? buildThreadingHeaders({
          headerMessageId: input.inReplyTo.headerMessageId,
          references: input.inReplyTo.references,
        })
      : {}),
    headers: { "X-Mailer": `${BRAND_NAME} Web` },
  };
  const redirected = redirectToEmailTestSink(options);
  const forStoring = await build(redirected, true);
  const forSending = await build(redirected, false);
  const recipients = [redirected.to, redirected.cc, redirected.bcc]
    .flatMap((list) => (Array.isArray(list) ? list : [list ?? ""]))
    .map((list) => (typeof list === "string" ? list : (list.address ?? "")))
    .flatMap((list) => splitRecipientList(list ?? ""))
    .map((address) => extractEmailAddress(address))
    .filter(Boolean);
  return {
    messageId,
    forSending,
    forStoring,
    envelope: {
      from: extractEmailAddress(input.from),
      to: [...new Set(recipients)],
    },
  };
}

function build(options: Mail.Options, keepBcc: boolean) {
  const compiled = new MailComposer(options).compile();
  compiled.keepBcc = keepBcc;
  return compiled.build();
}

export function newMessageId(from: string) {
  const domain = extractEmailAddress(from).split("@")[1] ?? "localhost";
  return `<${randomUUID()}@${domain}>`;
}

/** Drops a Bcc header from a stored message before it is sent. */
export function withoutBccHeader(raw: Buffer): Buffer {
  const text = raw.toString("binary");
  const end = text.indexOf("\r\n\r\n");
  if (end === -1) return raw;
  const head = text
    .slice(0, end)
    .replace(/^bcc:[^\r\n]*(\r\n[ \t][^\r\n]*)*\r\n?/gim, "");
  return Buffer.from(head + text.slice(end), "binary");
}
