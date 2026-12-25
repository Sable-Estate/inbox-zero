import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import {
  ArchiveIcon,
  BellIcon,
  Clock3Icon,
  FileIcon,
  InboxIcon,
  type LucideIcon,
  MegaphoneIcon,
  MessagesSquareIcon,
  SendIcon,
  ShieldAlertIcon,
  SparklesIcon,
  StarIcon,
  Trash2Icon,
  UserIcon,
  Users2Icon,
} from "lucide-react";
import { GmailLabel } from "@/utils/gmail/label";
import { OUTLOOK_INBOX_SECTIONS } from "@/utils/outlook/inbox-sections";

/** Where a sidebar row navigates. Mirrors the mail page's `?type=` query shape. */
export type MailNavTarget =
  | { kind: "type"; type: string }
  | { kind: "label"; labelId: string }
  | { kind: "folder"; folderId: string };

type SystemItem = {
  name: string;
  label: MessageDescriptor;
  type: string;
  /** null means the row never shows a count (a "sent unread" number is noise). */
  countId: string | null;
  Icon: LucideIcon;
};

export const MAIL_SCHEDULED_TYPE = "scheduled";

/** Everything the inbox isn't. Visited rarely enough to stay behind a toggle. */
export const MAILBOX_ITEMS: SystemItem[] = [
  {
    name: "Drafts",
    label: msg`Drafts`,
    type: "draft",
    countId: "DRAFT",
    Icon: FileIcon,
  },
  {
    name: "Sent",
    label: msg`Sent`,
    type: "sent",
    countId: null,
    Icon: SendIcon,
  },
  {
    name: "Archived",
    label: msg`Archived`,
    type: "archive",
    countId: null,
    Icon: ArchiveIcon,
  },
  {
    name: "Starred",
    label: msg`Starred`,
    type: "starred",
    countId: null,
    Icon: StarIcon,
  },
  {
    name: "Scheduled",
    label: msg`Scheduled`,
    type: MAIL_SCHEDULED_TYPE,
    countId: null,
    Icon: Clock3Icon,
  },
  {
    name: "Spam",
    label: msg`Spam`,
    type: "spam",
    countId: null,
    Icon: ShieldAlertIcon,
  },
  {
    name: "Trash",
    label: msg`Trash`,
    type: "trash",
    countId: null,
    Icon: Trash2Icon,
  },
];

export type MailCategory = {
  name: string;
  label: MessageDescriptor;
  type: string;
  Icon: LucideIcon;
};

export const MAIL_CATEGORIES: MailCategory[] = [
  {
    name: "Personal",
    label: msg`Personal`,
    type: GmailLabel.PERSONAL,
    Icon: UserIcon,
  },
  {
    name: "Social",
    label: msg`Social`,
    type: GmailLabel.SOCIAL,
    Icon: Users2Icon,
  },
  {
    name: "Updates",
    label: msg`Updates`,
    type: GmailLabel.UPDATES,
    Icon: BellIcon,
  },
  {
    name: "Forums",
    label: msg`Forums`,
    type: GmailLabel.FORUMS,
    Icon: MessagesSquareIcon,
  },
  {
    name: "Promotions",
    label: msg`Promotions`,
    type: GmailLabel.PROMOTIONS,
    Icon: MegaphoneIcon,
  },
];

const OUTLOOK_INBOX_SECTION_LABELS: Record<
  (typeof OUTLOOK_INBOX_SECTIONS)[number]["type"],
  MessageDescriptor
> = {
  focused: msg`Focused`,
  other: msg`Other`,
};

export const OUTLOOK_INBOX_CATEGORIES: MailCategory[] =
  OUTLOOK_INBOX_SECTIONS.map((section) => ({
    ...section,
    label: OUTLOOK_INBOX_SECTION_LABELS[section.type],
    Icon: section.type === "focused" ? SparklesIcon : InboxIcon,
  }));

export function getMailCategories({
  isGoogle,
  isOutlook,
}: {
  isGoogle: boolean;
  isOutlook: boolean;
}): MailCategory[] {
  if (isGoogle) return MAIL_CATEGORIES;
  if (isOutlook) return OUTLOOK_INBOX_CATEGORIES;
  return [];
}

export function getMailNavPath(target: MailNavTarget): `/${string}` {
  switch (target.kind) {
    case "label":
      return `/mail?type=label&labelId=${encodeURIComponent(target.labelId)}`;
    case "folder":
      return `/mail?type=folder&folderId=${encodeURIComponent(target.folderId)}`;
    case "type":
      return `/mail?type=${encodeURIComponent(target.type)}`;
  }
}
