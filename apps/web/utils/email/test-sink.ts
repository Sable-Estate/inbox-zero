import type Mail from "nodemailer/lib/mailer";

type Recipients = Pick<Mail.Options, "to" | "cc" | "bcc" | "subject">;

export function redirectToEmailTestSink<T extends Recipients>(message: T): T {
  const sink = process.env.EMAIL_TEST_SINK?.trim();
  if (!sink) return message;

  const intended = formatIntendedRecipients(message);
  return {
    ...message,
    to: sink,
    cc: undefined,
    bcc: undefined,
    ...(message.subject !== undefined && {
      subject: `[Test recipients: ${intended}] ${message.subject}`,
    }),
  };
}

export function redirectRawMessageToEmailTestSink(raw: string): string {
  const sink = process.env.EMAIL_TEST_SINK?.trim();
  if (!sink) return raw;

  const match = /^([\s\S]*?)\r?\n\r?\n/.exec(raw);
  if (!match) return raw;
  const headers = match[1].split(/\r?\n/);
  const recipients: Recipients = {};
  let subject: string | undefined;
  const kept: string[] = [];
  for (const header of headers) {
    const [name, ...value] = header.split(":");
    const key = name.toLowerCase();
    if (key === "to" || key === "cc" || key === "bcc") {
      recipients[key] = [recipients[key], value.join(":").trim()]
        .filter(Boolean)
        .join(", ");
    } else if (key === "subject") {
      subject = value.join(":").trim();
    } else if (!/^\s/.test(header)) {
      kept.push(header);
    }
  }
  const redirected = redirectToEmailTestSink({
    ...recipients,
    subject: subject ?? "",
  });
  return `${kept.join("\r\n")}\r\nTo: ${redirected.to}\r\nSubject: ${redirected.subject}\r\n${raw.slice(match[1].length)}`;
}

function formatIntendedRecipients({ to, cc, bcc }: Recipients) {
  return [to && `to ${to}`, cc && `cc ${cc}`, bcc && `bcc ${bcc}`]
    .filter(Boolean)
    .join("; ");
}
