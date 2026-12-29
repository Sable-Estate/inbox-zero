import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

// The compose helpers throw English errors, which stay in the console and
// logs. These translate the ones they raise themselves for toasts; errors that
// come from the server or the mail engine pass through unchanged.
const COMPOSE_ERROR_MESSAGES: Record<string, MessageDescriptor> = {
  "There was an error sending the email": msg`There was an error sending the email`,
  "Could not save this email on the device.": msg`Could not save this email on the device.`,
  "Could not queue this email. Try again.": msg`Could not queue this email. Try again.`,
  "This reply is already queued with different content. Check the thread delivery status.": msg`This reply is already queued with different content. Check the thread delivery status.`,
  "Mail is full of pending actions. Wait for some to finish, then try again.": msg`Mail is full of pending actions. Wait for some to finish, then try again.`,
  "This device does not have enough storage for that mail action.": msg`This device does not have enough storage for that mail action.`,
  "Could not load the draft's attachments.": msg`Could not load the draft's attachments.`,
  "Could not upload the attachment. Try again.": msg`Could not upload the attachment. Try again.`,
  "An attachment changed while it was being uploaded.": msg`An attachment changed while it was being uploaded.`,
  "Could not remove the attachment.": msg`Could not remove the attachment.`,
  "The draft this letter was written in is gone. Nothing was sent.": msg`The draft this letter was written in is gone. Nothing was sent.`,
  "Could not prepare the letter in the other mailbox. Nothing was sent.": msg`Could not prepare the letter in the other mailbox. Nothing was sent.`,
  "This email may have been sent. Check Sent before sending again.": msg`This email may have been sent. Check Sent before sending again.`,
  "Reconnect your email account to send this reply.": msg`Reconnect your email account to send this reply.`,
  "Reload your other tabs, then send again.": msg`Reload your other tabs, then send again.`,
};

export function getComposeErrorMessage(
  error: unknown,
  i18n: I18n,
  fallback?: string,
) {
  let message: string;
  if (error instanceof Error) message = error.message;
  else if (typeof error === "string") message = error;
  else return fallback ?? "";
  const descriptor = COMPOSE_ERROR_MESSAGES[message];
  if (descriptor) return i18n._(descriptor);

  const signIn = message.match(/^Sign in to (.+) again to send from it\.$/);
  if (signIn) {
    const address = signIn[1];
    return i18n._(msg`Sign in to ${address} again to send from it.`);
  }

  const mayBeSent = message.match(
    /^This email may have been sent\. Check Sent in (.+) before sending again\.$/,
  );
  if (mayBeSent) {
    const address = mayBeSent[1];
    return i18n._(
      msg`This email may have been sent. Check Sent in ${address} before sending again.`,
    );
  }

  const unreadable = message.match(
    /^Could not read (.+)\. Nothing was sent\.$/,
  );
  if (unreadable) {
    const filename = unreadable[1];
    return i18n._(msg`Could not read ${filename}. Nothing was sent.`);
  }

  const attachFailed = message.match(/^Could not attach (.+)\.$/);
  if (attachFailed) {
    const filename = attachFailed[1].replace(/\. Try again$/, "");
    return filename === attachFailed[1]
      ? i18n._(msg`Could not attach ${filename}.`)
      : i18n._(msg`Could not attach ${filename}. Try again.`);
  }

  const unconfirmed = message.match(/^Could not confirm (.+) was attached\.$/);
  if (unconfirmed) {
    const filename = unconfirmed[1];
    return i18n._(msg`Could not confirm ${filename} was attached.`);
  }

  return message;
}
