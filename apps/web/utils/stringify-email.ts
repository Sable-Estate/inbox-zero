import {
  escapeHtml,
  removeExcessiveWhitespace,
  truncate,
} from "@/utils/string";
import { readableText } from "@/utils/ai/readable-text";
import type { EmailForLLM } from "@/utils/types";

// Email fields are attacker-controlled. Escape them before interpolating into
// the XML-style delimiters so crafted content (e.g. "</body></email>...") can't
// break out of its tag and be read by the model as out-of-band instructions.
export function stringifyEmail(email: EmailForLLM, maxLength: number) {
  // not sure we need to do truncate/removeExcessiveWhitespace here as `emailToContent` will do this. but need to make sure it's always called
  const emailParts = [
    `<from>${cleanForPrompt(email.from)}</from>`,
    email.replyTo && `<replyTo>${cleanForPrompt(email.replyTo)}</replyTo>`,
    email.to && `<to>${cleanForPrompt(email.to)}</to>`,
    email.cc && `<cc>${cleanForPrompt(email.cc)}</cc>`,
    email.date && `<date>${email.date.toISOString()}</date>`,
    `<subject>${cleanForPrompt(email.subject)}</subject>`,
    // Escape last, after truncation, so an entity is never split mid-sequence.
    `<body>${cleanForPrompt(truncate(removeExcessiveWhitespace(readableText(email.content)), maxLength))}</body>`,
  ];

  if (email.attachments && email.attachments.length > 0) {
    const attachmentsXml = email.attachments
      .map(
        (att) =>
          `<attachment filename="${cleanForPrompt(att.filename)}" type="${cleanForPrompt(att.mimeType)}" size="${att.size}" />`,
      )
      .join("\n");
    emailParts.push(`<attachments>\n${attachmentsXml}\n</attachments>`);
  }

  return emailParts.filter(Boolean).join("\n");
}

export function stringifyEmailSimple(email: EmailForLLM) {
  const emailParts = [
    `<from>${cleanForPrompt(email.from)}</from>`,
    `<subject>${cleanForPrompt(email.subject)}</subject>`,
    `<body>${cleanForPrompt(email.content)}</body>`,
  ];

  return emailParts.filter(Boolean).join("\n");
}

export function stringifyEmailFromBody(email: EmailForLLM) {
  const emailParts = [
    `<from>${cleanForPrompt(email.from)}</from>`,
    `<body>${cleanForPrompt(email.content)}</body>`,
  ];

  return emailParts.filter(Boolean).join("\n");
}

function cleanForPrompt(text: string) {
  return escapeHtml(readableText(text));
}
