import { env } from "@/env";

const GOOGLE_CONTACTS_SCOPE =
  "https://www.googleapis.com/auth/contacts.readonly";
// Granted to mailboxes linked before the address book was read-only.
const GOOGLE_CONTACTS_WRITE_SCOPE = "https://www.googleapis.com/auth/contacts";
const GOOGLE_OTHER_CONTACTS_SCOPE =
  "https://www.googleapis.com/auth/contacts.other.readonly";

export const REQUIRED_SCOPES = [
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",

  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.settings.basic",
] as const;

export const SCOPES = [
  ...REQUIRED_SCOPES,
  // Saved Contacts and Other Contacts are optional. They are asked for on the
  // consent screen only; a refusal never keeps a mailbox out.
  ...(env.NEXT_PUBLIC_CONTACTS_ENABLED ? [GOOGLE_CONTACTS_SCOPE] : []),
  ...(env.NEXT_PUBLIC_CONTACTS_ENABLED &&
  env.NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED
    ? [GOOGLE_OTHER_CONTACTS_SCOPE]
    : []),
];

export const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events", // For writing/creating events in the future
  "https://www.googleapis.com/auth/calendar.freebusy", // For checking free/busy status
  // "https://www.googleapis.com/auth/calendar.settings.readonly", // For reading calendar settings
  // "https://www.googleapis.com/auth/calendar.settings", // For modifying calendar settings
  // "https://www.googleapis.com/auth/calendar.calendars.readonly", // For reading calendar metadata
  // "https://www.googleapis.com/auth/calendar.calendars", // For creating/managing calendars
];

// Which address books a stored grant allows reading. An older grant of the
// full contacts scope counts as the saved one.
export function getGoogleContactsGrant(
  grantedScope: string | null | undefined,
) {
  const granted = new Set((grantedScope ?? "").split(/[,\s]+/).filter(Boolean));
  return {
    saved:
      granted.has(GOOGLE_CONTACTS_SCOPE) ||
      granted.has(GOOGLE_CONTACTS_WRITE_SCOPE),
    other: granted.has(GOOGLE_OTHER_CONTACTS_SCOPE),
  };
}
