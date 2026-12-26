import { extractEmailAddress, splitRecipientList } from "@/utils/email";

type RecipientFields = { to?: string; cc?: string; bcc?: string };

/**
 * The recipients after the sender of a reply changes. The new sender is never
 * among them. Reply all keeps the mailbox that was written from in Cc when the
 * original email was addressed to it; a plain reply never adds it.
 */
export function getRecipientsAfterSenderChange({
  recipients,
  previousSender,
  newSender,
  originalRecipients,
  replyAll,
}: {
  recipients: RecipientFields;
  previousSender: string;
  newSender: string;
  /** To and Cc of the email being answered. */
  originalRecipients: string | undefined;
  replyAll: boolean;
}): RecipientFields {
  const newAddress = extractEmailAddress(newSender).toLowerCase();
  const previousAddress = extractEmailAddress(previousSender).toLowerCase();
  const withoutNewSender = (list: string | undefined) =>
    splitRecipientList(list ?? "")
      .filter(
        (recipient) =>
          extractEmailAddress(recipient).toLowerCase() !== newAddress,
      )
      .join(", ");

  const to = withoutNewSender(recipients.to);
  let cc = withoutNewSender(recipients.cc);
  const bcc = withoutNewSender(recipients.bcc);

  const wasRecipient = splitRecipientList(originalRecipients ?? "").some(
    (recipient) =>
      extractEmailAddress(recipient).toLowerCase() === previousAddress,
  );
  const alreadyListed = [to, cc, bcc].some((list) =>
    splitRecipientList(list).some(
      (recipient) =>
        extractEmailAddress(recipient).toLowerCase() === previousAddress,
    ),
  );
  if (
    replyAll &&
    wasRecipient &&
    previousAddress !== newAddress &&
    !alreadyListed
  )
    cc = [cc, previousSender].filter(Boolean).join(", ");

  return { to, cc, bcc };
}

/** A forward keeps the mailbox that received it: only that one can attach its files. */
export function canReplyFromOtherMailbox(replyingToEmail: {
  forwardedMessageId?: string;
}) {
  return !replyingToEmail.forwardedMessageId;
}

/**
 * The mailboxes a reply can be sent from. A person with one mailbox is not
 * shown a picker; a forward keeps none.
 */
export function getReplyFromAccounts<Account extends { id: string }>(
  replyingToEmail: { forwardedMessageId?: string } | undefined,
  accounts: Account[] | undefined,
) {
  if (!replyingToEmail) return accounts;
  if (!canReplyFromOtherMailbox(replyingToEmail)) return;
  return accounts && accounts.length > 1 ? accounts : undefined;
}
