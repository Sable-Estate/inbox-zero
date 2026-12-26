export const OUTLOOK_LINKING_STATE_COOKIE_NAME = "outlook_linking_state";
// Set when Microsoft answered the consent screen with an error: the next try
// within the hour asks for the required permissions only.
export const OUTLOOK_CONSENT_ERROR_COOKIE_NAME = "outlook_consent_error";
export const OUTLOOK_CONSENT_ERROR_MAX_AGE_SECONDS = 60 * 60;

export const WELL_KNOWN_FOLDERS = {
  inbox: "inbox",
  sentitems: "sentitems",
  drafts: "drafts",
  archive: "archive",
  deleteditems: "deleteditems",
  junkemail: "junkemail",
} as const;

export const OutlookLabel = {
  INBOX: "INBOX",
  SENT: "SENT",
  UNREAD: "UNREAD",
  STARRED: "STARRED",
  IMPORTANT: "IMPORTANT",
  SPAM: "SPAM",
  TRASH: "TRASH",
  DRAFT: "DRAFT",
  ARCHIVE: "ARCHIVE",
} as const;
