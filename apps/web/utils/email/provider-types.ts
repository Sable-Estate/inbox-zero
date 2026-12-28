export function isGoogleProvider(
  provider: string | null | undefined,
): provider is "google" {
  return provider === "google";
}

export function isMicrosoftProvider(
  provider: string | null | undefined,
): provider is "microsoft" {
  return provider === "microsoft";
}

export function isImapProvider(
  provider: string | null | undefined,
): provider is "imap" {
  return provider === "imap";
}

/**
 * Mailboxes whose screens show labels the way Gmail does: Gmail itself, and
 * IMAP mailboxes, whose labels are kept in our own database.
 */
export function hasGmailStyleLabels(provider: string | null | undefined) {
  return isGoogleProvider(provider) || isImapProvider(provider);
}
