import type { MailMessage } from "../../contract";

export type ComposeSeed = {
  key: string;
  emailAccountId: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  replyToMessageId?: string;
  draftId?: string;
  /** The address of the mailbox the mail leaves from, for showing. */
  from?: string;
  /** A line to show with the draft, by the name of its word. */
  note?: "forwardNoAttachments";
};

/** Splits an address list at commas that are outside quotes and angle brackets. */
export function splitAddresses(list: string) {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let angled = false;
  for (const char of list) {
    if (char === '"') quoted = !quoted;
    else if (char === "<" && !quoted) angled = true;
    else if (char === ">" && !quoted) angled = false;
    if (char === "," && !quoted && !angled) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function bare(address: string) {
  return (address.match(/<([^>]+)>/)?.[1] ?? address).trim().toLowerCase();
}

function withPrefix(subject: string, prefix: "Re" | "Fwd") {
  const pattern = prefix === "Re" ? /^re:\s*/i : /^(fwd?|fw):\s*/i;
  return pattern.test(subject.trim())
    ? subject.trim()
    : `${prefix}: ${subject.trim()}`;
}

function quoted(message: MailMessage) {
  const text = message.body
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `\n\n${message.from} wrote on ${message.date}:\n${text}`;
}

export function replySeed(
  message: MailMessage,
  own: { id: string; email: string },
  all: boolean,
): ComposeSeed {
  const mine = own.email.toLowerCase();
  const fromMe = bare(message.from) === mine;
  const sender = message.replyTo || message.from;
  const others = (list: string) =>
    splitAddresses(list).filter((address) => bare(address) !== mine);
  // A reply to one's own mail goes to the people it was sent to.
  let recipients = [sender];
  if (fromMe) recipients = splitAddresses(message.to);
  else if (all) recipients = [sender, ...others(message.to)];
  let to = recipients.filter(
    (address, index, array) =>
      bare(address) !== mine &&
      array.findIndex((other) => bare(other) === bare(address)) === index,
  );
  // A mail sent only to oneself is answered to oneself.
  if (!to.length) to = [sender];
  const cc = all
    ? others(message.cc).filter(
        (address) => !to.some((target) => bare(target) === bare(address)),
      )
    : [];
  return {
    key: `${all ? "all" : "reply"}:${message.id}`,
    emailAccountId: own.id,
    from: own.email,
    to: to.join(", "),
    cc: cc.join(", "),
    subject: withPrefix(message.subject, "Re"),
    body: quoted(message),
    replyToMessageId: message.id,
  };
}

export function forwardSeed(
  message: MailMessage,
  own: { id: string; email: string },
): ComposeSeed {
  const header = [
    "---------- Forwarded message ----------",
    `From: ${message.from}`,
    `Date: ${message.date}`,
    `Subject: ${message.subject}`,
    `To: ${message.to}`,
  ].join("\n");
  return {
    key: `forward:${message.id}`,
    emailAccountId: own.id,
    from: own.email,
    to: "",
    cc: "",
    subject: withPrefix(message.subject, "Fwd"),
    body: `\n\n${header}\n\n${message.body.trim()}`,
    ...((message.attachments ?? []).some((item) => !item.inline) && {
      note: "forwardNoAttachments" as const,
    }),
  };
}

export function newSeed(emailAccountId: string): ComposeSeed {
  return {
    key: `new:${Date.now()}`,
    emailAccountId,
    to: "",
    cc: "",
    subject: "",
    body: "",
  };
}
