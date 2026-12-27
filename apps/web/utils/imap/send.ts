import type { Logger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import {
  createSmtpTransport,
  type ImapAccountSettings,
} from "@/utils/imap/connection";
import { classifyImapError } from "@/utils/imap/errors";
import type { ImapNetwork } from "@/utils/imap/network";

/**
 * Hands one message to the SMTP server, once. Nothing here retries: when the
 * connection breaks after the message data went out, the server may have taken
 * the message, so the error is not a SafeError and the caller treats the send
 * as uncertain instead of sending again. A failure before the data went out is
 * a SafeError, because the outcome is known.
 */
export async function submitMail({
  settings,
  network,
  raw,
  envelope,
  logger,
}: {
  settings: ImapAccountSettings;
  network?: ImapNetwork;
  raw: Buffer;
  envelope: { from: string; to: string[] };
  logger: Logger;
}): Promise<void> {
  if (envelope.to.length === 0) {
    throw new SafeError("Add at least one recipient before sending.");
  }
  const transport = await createSmtpTransport(settings, { network }).catch(
    (error) => {
      throw new SafeError(
        sendFailureText(classifyImapError(error, "smtp").kind),
      );
    },
  );
  try {
    await transport.sendMail({ envelope, raw });
  } catch (error) {
    const info = error as { code?: string; command?: string };
    logger.warn("SMTP send failed", { code: info.code, command: info.command });
    if (afterDataWasSent(info)) {
      throw new Error(
        "The mail server closed the connection while taking the message",
      );
    }
    throw new SafeError(sendFailureText(classifyImapError(error, "smtp").kind));
  } finally {
    transport.close();
  }
}

const BEFORE_DATA = new Set([
  "CONN",
  "EHLO",
  "HELO",
  "STARTTLS",
  "AUTH PLAIN",
  "AUTH LOGIN",
  "AUTH XOAUTH2",
  "MAIL FROM",
  "RCPT TO",
]);

function afterDataWasSent(error: { code?: string; command?: string }) {
  const command = error.command ?? "";
  if (BEFORE_DATA.has(command) || command.startsWith("AUTH")) return false;
  // A refusal after the data (EMESSAGE) is an answer; a lost connection is not.
  return error.code !== "EMESSAGE" && command !== "";
}

function sendFailureText(kind: string) {
  if (kind === "password_refused" || kind === "sending_refused") {
    return "The mail server refused to send. Check the password for this mailbox. Nothing was sent.";
  }
  if (kind === "throttled") {
    return "The mail server asked to slow down. Nothing was sent; try again in a few minutes.";
  }
  return "The mail server could not be reached. Nothing was sent.";
}
