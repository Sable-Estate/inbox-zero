export const MAILBOX_NAME_MAX_LENGTH = 24;

/**
 * Mid-tone colours that keep their contrast on both light and dark backgrounds.
 */
export const MAILBOX_COLORS = [
  { id: "blue", value: "#3b82f6" },
  { id: "teal", value: "#14b8a6" },
  { id: "green", value: "#22a35a" },
  { id: "amber", value: "#d98a0b" },
  { id: "orange", value: "#ea6a1f" },
  { id: "red", value: "#e04a4a" },
  { id: "pink", value: "#d9468f" },
  { id: "purple", value: "#8b5cf6" },
  { id: "indigo", value: "#5b6bd6" },
  { id: "slate", value: "#64748b" },
] as const;

export type MailboxColor = (typeof MAILBOX_COLORS)[number];

type MailboxInput = {
  id: string;
  email: string;
  mailboxName?: string | null;
  mailboxColor?: string | null;
};

export type MailboxDisplay = { id: string; name: string; color: MailboxColor };

export function getMailboxDisplays(
  mailboxes: MailboxInput[],
): MailboxDisplay[] {
  const localPartCounts = new Map<string, number>();
  for (const mailbox of mailboxes) {
    const key = localPart(mailbox.email).toLowerCase();
    localPartCounts.set(key, (localPartCounts.get(key) ?? 0) + 1);
  }

  return mailboxes.map((mailbox) => {
    const chosenName = mailbox.mailboxName?.trim();
    const local = localPart(mailbox.email);
    const isShared = (localPartCounts.get(local.toLowerCase()) ?? 0) > 1;
    const fallbackName = isShared
      ? `${local} (${domainFirstWord(mailbox.email)})`
      : local;
    return {
      id: mailbox.id,
      name: (chosenName || fallbackName).slice(0, MAILBOX_NAME_MAX_LENGTH),
      color:
        MAILBOX_COLORS.find((color) => color.id === mailbox.mailboxColor) ??
        colorForId(mailbox.id),
    };
  });
}

export function getMailboxDisplay(
  mailbox: MailboxInput,
  siblings: MailboxInput[] = [],
): MailboxDisplay {
  const all = siblings.some((other) => other.id === mailbox.id)
    ? siblings
    : [...siblings, mailbox];
  return getMailboxDisplays(all).find((d) => d.id === mailbox.id)!;
}

function colorForId(id: string): MailboxColor {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return MAILBOX_COLORS[hash % MAILBOX_COLORS.length];
}

function localPart(email: string) {
  return email.split("@")[0] || email;
}

function domainFirstWord(email: string) {
  return email.split("@")[1]?.split(".")[0] || "";
}
