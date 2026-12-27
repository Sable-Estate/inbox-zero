import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import {
  ArchiveIcon,
  BarChartBigIcon,
  BriefcaseIcon,
  CalendarIcon,
  FileTextIcon,
  FolderIcon,
  HardDriveIcon,
  InboxIcon,
  LightbulbIcon,
  type LucideIcon,
  MailsIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  MicIcon,
  MoreHorizontalIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  SparklesIcon,
  SunIcon,
  Users2Icon,
  UsersIcon,
  WorkflowIcon,
  ZapIcon,
} from "lucide-react";
import { prefixPath } from "@/utils/path";

export type NavigationFlags = {
  chatRead: boolean;
  cleaner: boolean;
  integrations: boolean;
  meetingBriefs: boolean;
  meetingRecorder: boolean;
  smartFiling: boolean;
  google: boolean;
  feedback: boolean;
  hasOrganization: boolean;
  workflows: boolean;
  projects: boolean;
  contacts: boolean;
};

export type AppNavigationItem = {
  name: string;
  label: MessageDescriptor;
  description?: MessageDescriptor;
  path: `/${string}`;
  icon: LucideIcon;
  built: boolean;
  condition?: boolean;
  count?: number;
  action?: "settings" | "feedback";
  external?: boolean;
  showUnreadIndicator?: boolean;
};

export function getAppNavigation(
  accountId: string,
  flags: NavigationFlags,
  counts: { emails?: number; messages?: number; discussions?: number } = {},
) {
  return APP_NAVIGATION.map((item) => ({
    ...item,
    href: prefixPath(accountId, item.path),
    count:
      item.name === "Emails"
        ? counts.emails
        : item.name === "Messages"
          ? counts.messages
          : undefined,
    showUnreadIndicator:
      item.name === "More" ? Boolean(counts.discussions) : undefined,
  })).filter(
    (item) =>
      item.built &&
      (item.name !== "Messages" || flags.chatRead) &&
      (item.name !== "Files" || flags.smartFiling) &&
      (item.name !== "Projects" || flags.projects),
  );
}

export function getMoreItems(
  accountId: string,
  flags: NavigationFlags,
  team: { hasTeam: boolean; unreadCount: number | null } = {
    hasTeam: false,
    unreadCount: null,
  },
) {
  return withNavigationFlags(MORE_ITEMS, flags, team)
    .filter((item) => item.condition)
    .map((item) => ({
      ...item,
      href: item.path ? prefixPath(accountId, item.path) : item.href,
      count: item.name === "Discussions" ? (team.unreadCount ?? 0) : undefined,
    }));
}

/**
 * `shownNames` are the destinations the bar being drawn really has. A page that
 * is in the bar belongs to that item, so More only claims pages the bar lacks.
 */
export function isAppNavigationActive(
  item: { name: string; href: string },
  pathname: string,
  shownNames: readonly string[] = APP_NAVIGATION.filter(
    (navItem) => navItem.built,
  ).map((navItem) => navItem.name),
) {
  const path = pathname.split("?")[0];
  if (item.name === "Emails")
    return (
      isPathOrChild(path, item.href) && !path.startsWith(`${item.href}/chats`)
    );
  if (item.name === "More") {
    if (isPathOrChild(path, item.href)) return true;
    const accountPath = item.href.slice(0, -"/more".length);
    return MORE_ITEMS.some((moreItem) => {
      if (shownNames.includes(moreItem.name)) return false;
      const href = moreItem.path
        ? `${accountPath}${moreItem.path}`
        : moreItem.href;
      return href?.startsWith("/") && isPathOrChild(path, href);
    });
  }
  return isPathOrChild(path, item.href);
}

/**
 * `quietNames` are items a screen with its own, more specific menu keeps from
 * showing as chosen, so only one row of the whole sidebar is.
 */
export function markActiveItems<T extends { name: string; href: string }>(
  items: T[],
  pathname: string,
  quietNames: readonly string[] = [],
) {
  return items.map((item) => ({
    ...item,
    active:
      !quietNames.includes(item.name) && isAppNavigationActive(item, pathname),
  }));
}

/** The round compose button belongs to the two screens where writing starts. */
export function showsMobileCompose(pathname: string) {
  const [, , page, child] = pathname.split("?")[0].split("/");
  return page === "today" || (page === "mail" && child !== "chats");
}

const APP_NAVIGATION: Array<
  Omit<AppNavigationItem, "condition"> & { href?: string }
> = [
  {
    name: "Today",
    label: msg`Today`,
    path: "/today",
    icon: SunIcon,
    built: true,
  },
  {
    name: "Emails",
    label: msg`Emails`,
    path: "/mail",
    icon: InboxIcon,
    built: true,
  },
  {
    name: "Messages",
    label: msg`Messages`,
    path: "/mail/chats",
    icon: MessageSquareIcon,
    built: true,
  },
  {
    name: "Calendar",
    label: msg`Calendar`,
    path: "/calendar",
    icon: CalendarIcon,
    built: false,
  },
  {
    name: "Files",
    label: msg`Files`,
    path: "/storage",
    icon: FolderIcon,
    built: true,
  },
  {
    name: "Projects",
    label: msg`Projects`,
    path: "/projects",
    icon: BriefcaseIcon,
    built: true,
  },
  {
    name: "More",
    label: msg`More`,
    path: "/more",
    icon: MoreHorizontalIcon,
    built: true,
  },
  {
    name: "Iris",
    label: msg`Iris`,
    path: "/iris",
    icon: SparklesIcon,
    built: false,
  },
];

function moreItem(
  item: Omit<AppNavigationItem, "built" | "path"> & {
    path?: `/${string}`;
    href?: string;
  },
) {
  return { ...item, built: true };
}

const MORE_ITEMS = [
  moreItem({
    name: "Projects",
    label: msg`Projects`,
    description: msg`Share emails and files with colleagues`,
    path: "/projects",
    icon: BriefcaseIcon,
  }),
  moreItem({
    name: "Contacts",
    label: msg`Contacts`,
    description: msg`People, across all your mailboxes`,
    path: "/contacts",
    icon: UsersIcon,
  }),
  moreItem({
    name: "Outputs",
    label: msg`Outputs`,
    description: msg`Answers from the assistant that you saved`,
    path: "/outputs",
    icon: FileTextIcon,
  }),
  moreItem({
    name: "Workflows",
    label: msg`Workflows`,
    description: msg`Steps that run for you, by hand or on a schedule`,
    path: "/workflows",
    icon: WorkflowIcon,
    condition: false,
  }),
  moreItem({
    name: "Rules and assistant",
    label: msg`Rules and assistant`,
    description: msg`Sort email in plain words`,
    path: "/automation",
    icon: SparklesIcon,
  }),
  moreItem({
    name: "Clean up",
    label: msg`Clean up`,
    description: msg`Bulk unsubscribe, bulk archive and deep clean`,
    path: "/bulk-unsubscribe",
    icon: ArchiveIcon,
  }),
  moreItem({
    name: "Deep Clean",
    label: msg`Deep Clean`,
    description: msg`Deep clean your inbox`,
    path: "/clean",
    icon: ArchiveIcon,
    condition: false,
  }),
  moreItem({
    name: "Email habits",
    label: msg`Email habits`,
    description: msg`Understand your email statistics`,
    path: "/stats",
    icon: BarChartBigIcon,
  }),
  moreItem({
    name: "Meetings",
    label: msg`Meetings`,
    description: msg`Review recorded meetings`,
    path: "/meetings",
    icon: MicIcon,
    condition: false,
  }),
  moreItem({
    name: "Meeting briefs",
    label: msg`Meeting briefs`,
    description: msg`Prepare for your next meeting`,
    path: "/briefs",
    icon: FileTextIcon,
    condition: false,
  }),
  moreItem({
    name: "Calendar connections",
    label: msg`Calendar connections`,
    description: msg`Connect and manage calendars`,
    path: "/calendars",
    icon: CalendarIcon,
  }),
  moreItem({
    name: "Filing rules",
    label: msg`Filing rules`,
    description: msg`Choose where attachments are filed`,
    path: "/drive",
    icon: HardDriveIcon,
  }),
  moreItem({
    name: "Channels",
    label: msg`Channels`,
    description: msg`Manage delivery channels`,
    path: "/channels",
    icon: MessagesSquareIcon,
  }),
  moreItem({
    name: "Integrations",
    label: msg`Integrations`,
    description: msg`Connect your other tools`,
    path: "/integrations",
    icon: ZapIcon,
    condition: false,
  }),
  moreItem({
    name: "Team",
    label: msg`Team`,
    description: msg`Manage your organization`,
    path: "/organization",
    icon: Users2Icon,
    condition: false,
  }),
  moreItem({
    name: "Discussions",
    label: msg`Discussions`,
    description: msg`Talk with your team`,
    href: "/shared",
    icon: MessagesSquareIcon,
    condition: false,
  }),
  moreItem({
    name: "Create organization",
    label: msg`Create organization`,
    description: msg`Set up a team workspace`,
    path: "/organization/create",
    icon: Users2Icon,
    condition: false,
  }),
  moreItem({
    name: "Settings",
    label: msg`Settings`,
    description: msg`Set up your account and preferences`,
    path: "/settings",
    icon: SettingsIcon,
  }),
  moreItem({
    name: "Get the app",
    label: msg`Get the app`,
    description: msg`Use Raven Elite on all your devices`,
    href: "/download",
    icon: SmartphoneIcon,
    external: true,
  }),
  moreItem({
    name: "Feedback",
    label: msg`Feedback`,
    description: msg`Tell us what would help`,
    href: "/feature-requests",
    icon: LightbulbIcon,
    action: "feedback",
  }),
  moreItem({
    name: "Cold Email Blocker",
    label: msg`Cold Email Blocker`,
    description: msg`Keep unwanted cold email out`,
    path: "/cold-email-blocker",
    icon: ShieldCheckIcon,
    condition: false,
  }),
  moreItem({
    name: "Bulk Archive",
    label: msg`Bulk Archive`,
    description: msg`Archive old email in bulk`,
    path: "/bulk-archive",
    icon: MailsIcon,
  }),
];

export function withNavigationFlags(
  items: typeof MORE_ITEMS,
  flags: NavigationFlags,
  team: { hasTeam: boolean; unreadCount: number | null },
) {
  return items.map((item) => {
    let condition = true;
    if (item.name === "Discussions") condition = team.hasTeam;
    if (item.name === "Meetings") condition = flags.meetingRecorder;
    if (item.name === "Meeting briefs") condition = flags.meetingBriefs;
    if (item.name === "Integrations") condition = flags.integrations;
    if (item.name === "Team") condition = flags.hasOrganization;
    if (item.name === "Create organization") condition = !flags.hasOrganization;
    if (item.name === "Deep Clean") condition = flags.cleaner && flags.google;
    if (item.name === "Filing rules") condition = flags.smartFiling;
    if (item.name === "Projects") condition = flags.projects;
    if (item.name === "Contacts") condition = flags.contacts;
    if (item.name === "Cold Email Blocker") condition = flags.google;
    if (item.name === "Feedback") condition = flags.feedback;
    // There is no app page to open yet.
    if (item.name === "Get the app") condition = false;
    if (item.name === "Workflows") condition = flags.workflows;
    return { ...item, condition };
  });
}

function isPathOrChild(path: string, href: string) {
  return path === href || path.startsWith(`${href}/`);
}
