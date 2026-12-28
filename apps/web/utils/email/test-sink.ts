import type Mail from "nodemailer/lib/mailer";

type Recipients = Pick<Mail.Options, "to" | "cc" | "bcc" | "subject">;

export function redirectToEmailTestSink<T extends Recipients>(message: T): T {
  const sink = process.env.EMAIL_TEST_SINK?.trim();
  if (!sink) return message;

  if (process.env.NODE_ENV === "production") {
    process.emitWarning(
      "EMAIL_TEST_SINK is enabled; all outgoing mail will use the test sink",
    );
  }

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

export function redirectRawMessageToEmailTestSink(message: string): string {
  const sink = process.env.EMAIL_TEST_SINK?.trim();
  if (!sink) return message;
  const raw = /\r?\n\r?\n/.test(message)
    ? message
    : `${message.replace(/\r?\n$/, "")}\r\n\r\n`;

  const match = /^([\s\S]*?)\r?\n\r?\n/.exec(raw);
  if (!match) return message;
  const headers = match[1].split(/\r?\n/).reduce<string[]>((unfolded, line) => {
    if (/^\s/.test(line) && unfolded.length) {
      unfolded[unfolded.length - 1] += ` ${line.trim()}`;
    } else {
      unfolded.push(line);
    }
    return unfolded;
  }, []);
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
    } else {
      kept.push(header);
    }
  }
  const redirected = redirectToEmailTestSink({
    ...recipients,
    subject: subject ?? "",
  });
  const redirectedHeaders = [
    ...kept,
    `To: ${redirected.to}`,
    `Subject: ${redirected.subject}`,
  ];
  return `${redirectedHeaders.join("\r\n")}\r\n\r\n${raw.slice(match[0].length)}`;
}

function formatIntendedRecipients({ to, cc, bcc }: Recipients) {
  return [to && `to ${to}`, cc && `cc ${cc}`, bcc && `bcc ${bcc}`]
    .filter(Boolean)
    .join("; ");
}
