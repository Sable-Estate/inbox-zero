"use client";

import { useFeedbackEnabled } from "@/components/FeedbackEnabledContext";
import useSWR from "swr";
import { usePathname } from "next/navigation";
import { PenLineIcon } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { GetChatReadConversationsResponse } from "@/app/api/chat-read/conversations/route";
import { Kbd } from "@/components/Kbd";
import { SideNavMenu } from "@/components/SideNavMenu";
import { Button } from "@/components/ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import {
  useChatReadEnabled,
  useCleanerEnabled,
  useIntegrationsEnabled,
  useMeetingBriefsEnabled,
  useMeetingRecorderEnabled,
} from "@/hooks/useFeatureFlags";
import { useFolders } from "@/hooks/useFolders";
import { usePeopleEnabled } from "@/hooks/usePeopleEnabled";
import { useProjectsEnabled } from "@/hooks/useProjectsEnabled";
import { useCurrentOrganization } from "@/hooks/useCurrentOrganization";
import { useLabelCounts } from "@/hooks/useLabelCounts";
import { useLabels } from "@/hooks/useLabels";
import { env } from "@/env";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useComposeModal } from "@/providers/ComposeModalProvider";
import { isGoogleProvider } from "@/utils/email/provider-types";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import { useTeamNav } from "@/components/team-comments/use-team-nav";
import { useWorkflowsEnabled } from "@/hooks/useWorkflowsEnabled";
import {
  getAppNavigation,
  getMoreItems,
  markActiveItems,
  type NavigationFlags,
} from "./app-navigation";

export function useAppNavigation() {
  const { emailAccountId, emailAccount, provider } = useAccount();
  const accountId = emailAccount?.id || emailAccountId;
  const chatRead = useChatReadEnabled();
  const flags = useNavigationFlags(chatRead);
  const { userLabels } = useLabels();
  const { folders } = useFolders(provider);
  const { countsById } = useLabelCounts({
    emailAccountId: accountId,
    labels: userLabels,
    folders,
  });
  const { data } = useSWR<GetChatReadConversationsResponse>(
    chatRead ? "/api/chat-read/conversations?source=ALL" : null,
  );
  const team = useTeamNav();
  const messages = data?.conversations.filter(
    (conversation) => conversation.unreadCount > 0,
  ).length;
  return {
    accountId,
    flags,
    items: getAppNavigation(accountId, flags, {
      emails: countsById.get("INBOX")?.unread,
      messages,
      discussions: team.unreadCount ?? undefined,
    }),
    moreItems: getMoreItems(accountId, flags, team),
  };
}

export function AppNavigation({
  collapsed = false,
  onCompose,
  quietNames,
}: {
  collapsed?: boolean;
  onCompose?: () => void;
  quietNames?: readonly string[];
}) {
  const { t } = useLingui();
  const { onOpen } = useComposeModal();
  return (
    <>
      <SidebarGroup className="pb-1">
        <div
          className={
            collapsed
              ? "flex justify-center"
              : "px-2 pb-2 pt-1 text-lg font-semibold"
          }
        >
          {collapsed ? (
            <span className="sr-only">Raven Elite</span>
          ) : (
            "Raven Elite"
          )}
        </div>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              tooltip={t`New email`}
              sidebarName="left-sidebar"
              className="h-9"
            >
              <Button
                variant="default"
                onClick={onCompose ?? onOpen}
                aria-keyshortcuts="c"
                className="w-full justify-start bg-blue-600 text-white hover:bg-blue-700"
              >
                <PenLineIcon className="size-4" />
                <span className="flex-1 text-left">{t`New email`}</span>
                {!collapsed && <Kbd>{getShortcutHint("compose")}</Kbd>}
              </Button>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
      <SidebarGroup className="py-0">
        <AppNavigationLinks quietNames={quietNames} />
      </SidebarGroup>
    </>
  );
}

export function AppNavigationLinks({
  quietNames,
}: {
  quietNames?: readonly string[];
}) {
  const { t } = useLingui();
  const { pathname, items } = useNavigationItems();
  return (
    <nav aria-label={t`Primary navigation`}>
      <SideNavMenu
        aria-label="Primary"
        items={markActiveItems(items, pathname, quietNames)}
        activeHref={pathname}
      />
    </nav>
  );
}

export function useNavigationItems() {
  const { items } = useAppNavigation();
  const pathname = usePathname();
  return { items, pathname };
}

export function useNavigationFlags(chatRead: boolean): NavigationFlags {
  const { provider } = useAccount();
  return {
    chatRead,
    cleaner: Boolean(useCleanerEnabled()),
    integrations: Boolean(useIntegrationsEnabled()),
    meetingBriefs: Boolean(useMeetingBriefsEnabled()),
    meetingRecorder: Boolean(useMeetingRecorderEnabled()),
    smartFiling: env.NEXT_PUBLIC_SMART_FILING_ENABLED !== false,
    google: isGoogleProvider(provider),
    feedback: useFeedbackEnabled(),
    hasOrganization: Boolean(useCurrentOrganization()),
    workflows: useWorkflowsEnabled(),
    projects: useProjectsEnabled(),
    contacts: usePeopleEnabled(),
  };
}
