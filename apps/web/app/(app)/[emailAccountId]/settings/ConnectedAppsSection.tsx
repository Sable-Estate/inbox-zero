"use client";

import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  MessageCircleIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  SendIcon,
  XIcon,
} from "lucide-react";
import { useAction } from "next-safe-action/hooks";
import { CopyInput } from "@/components/CopyInput";
import { SlackNotificationTargetSelect } from "@/components/SlackNotificationTargetSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoadingContent } from "@/components/LoadingContent";
import {
  Item,
  ItemContent,
  ItemTitle,
  ItemActions,
  ItemSeparator,
} from "@/components/ui/item";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { toastSuccess, toastError, toastInfo } from "@/components/Toast";
import { useChatReadEnabled, useTeamsEnabled } from "@/hooks/useFeatureFlags";
import { useMessagingChannels } from "@/hooks/useMessagingChannels";
import useSWR from "swr";
import type { GetChatReadConnectionsResponse } from "@/app/api/chat-read/connections/route";
import type { GetChatReadSlackAuthUrlResponse } from "@/app/api/chat-read/slack/auth-url/route";
import type { GetChatReadTeamsAuthUrlResponse } from "@/app/api/chat-read/teams/auth-url/route";
import {
  disconnectChatReadAction,
  syncChatReadAction,
} from "@/utils/actions/chat-read";
import {
  createMessagingLinkCodeAction,
  disconnectChannelAction,
  linkSlackWorkspaceAction,
} from "@/utils/actions/messaging-channels";
import { fetchWithAccount } from "@/utils/fetch";
import { captureException } from "@/utils/error";
import { getActionErrorMessage } from "@/utils/error";
import { redirectToSafeUrl } from "@/utils/redirect";
import type { GetSlackAuthUrlResponse } from "@/app/api/slack/auth-url/route";
import {
  type MessagingProvider,
  MessagingRoutePurpose,
} from "@/generated/prisma/enums";
import { BRAND_NAME } from "@/utils/branding";

type LinkableMessagingProvider = "TEAMS" | "TELEGRAM";

const PROVIDER_CONFIG: Partial<
  Record<MessagingProvider, { name: string; icon: typeof MessageSquareIcon }>
> = {
  SLACK: { name: "Slack", icon: MessagesSquareIcon },
  TEAMS: { name: "Teams", icon: MessageCircleIcon },
  TELEGRAM: { name: "Telegram", icon: SendIcon },
};

export function ConnectedAppsSection({
  emailAccountId,
}: {
  emailAccountId: string;
}) {
  const { t } = useLingui();
  const {
    data: channelsData,
    isLoading,
    error,
    mutate: mutateChannels,
  } = useMessagingChannels(emailAccountId);
  const [connectingSlack, setConnectingSlack] = useState(false);
  const [existingWorkspace, setExistingWorkspace] = useState<{
    teamId: string;
    teamName: string;
  } | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [linkCodeDialog, setLinkCodeDialog] = useState<{
    provider: LinkableMessagingProvider;
    code: string;
    botUrl?: string | null;
  } | null>(null);

  const connectedChannels =
    channelsData?.channels.filter((channel) => channel.isConnected) ?? [];
  const hasSlack = connectedChannels.some(
    (channel) => channel.provider === "SLACK",
  );
  const hasTeams = connectedChannels.some(
    (channel) => channel.provider === "TEAMS",
  );
  const hasTelegram = connectedChannels.some(
    (channel) => channel.provider === "TELEGRAM",
  );
  const teamsEnabled = useTeamsEnabled();
  const chatReadEnabled = useChatReadEnabled();
  const slackAvailable =
    channelsData?.availableProviders?.includes("SLACK") ?? false;
  const teamsAvailable =
    (channelsData?.availableProviders?.includes("TEAMS") ?? false) &&
    !!teamsEnabled;
  const telegramAvailable =
    channelsData?.availableProviders?.includes("TELEGRAM") ?? false;

  const { execute: executeLinkSlack, status: linkStatus } = useAction(
    linkSlackWorkspaceAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        toastSuccess({ description: t`Slack connected` });
        setExistingWorkspace(null);
        setAuthUrl(null);
        mutateChannels();
      },
      onError: (error) => {
        const msg = getActionErrorMessage(error.error, t`Failed to link Slack`);
        if (msg?.includes("Could not find your Slack account") && authUrl) {
          toastInfo({
            title: t`Email not found in Slack`,
            description: t`Redirecting to Slack authorization...`,
          });
          redirectToSafeUrl(authUrl, { allowExternal: true });
        } else {
          toastError({ description: msg });
        }
      },
    },
  );

  const { execute: executeCreateLinkCode, status: linkCodeStatus } = useAction(
    createMessagingLinkCodeAction.bind(null, emailAccountId),
    {
      onSuccess: ({ data }) => {
        if (!data?.code || !data.provider) return;
        setLinkCodeDialog({
          provider: data.provider,
          code: data.code,
          botUrl: data.botUrl || null,
        });
      },
      onError: (error) => {
        toastError({
          description: getActionErrorMessage(
            error.error,
            t`Failed to generate code`,
          ),
        });
      },
    },
  );

  if (
    !isLoading &&
    !chatReadEnabled &&
    !slackAvailable &&
    !teamsAvailable &&
    !telegramAvailable &&
    connectedChannels.length === 0
  )
    return null;

  const handleConnectSlack = async () => {
    setConnectingSlack(true);
    try {
      const res = await fetchWithAccount({
        url: "/api/slack/auth-url",
        emailAccountId,
      });
      if (!res.ok) {
        throw new Error("Failed to get Slack auth URL");
      }
      const data: GetSlackAuthUrlResponse = await res.json();

      if (data.existingWorkspace) {
        setExistingWorkspace(data.existingWorkspace);
        setAuthUrl(data.url);
        setConnectingSlack(false);
        return;
      }

      if (data.url) {
        redirectToSafeUrl(data.url, { allowExternal: true });
      } else {
        throw new Error("No auth URL returned");
      }
    } catch (error) {
      captureException(error, {
        extra: { context: "Slack OAuth initiation" },
      });
      toastError({ description: t`Failed to connect Slack` });
      setConnectingSlack(false);
    }
  };

  const handleLinkSlack = () => {
    if (!existingWorkspace) return;
    executeLinkSlack({ teamId: existingWorkspace.teamId });
  };

  const handleCreateLinkCode = (provider: LinkableMessagingProvider) => {
    executeCreateLinkCode({ provider });
  };

  return (
    <>
      <ItemSeparator />
      <Item size="sm">
        <ItemContent>
          <ItemTitle>
            <Trans>Connected Apps</Trans>
          </ItemTitle>
        </ItemContent>
        <ItemActions>
          <div className="flex items-center gap-2">
            {!hasSlack &&
              slackAvailable &&
              (existingWorkspace ? (
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={linkStatus === "executing"}
                    onClick={handleLinkSlack}
                  >
                    <MessagesSquareIcon className="mr-2 h-4 w-4" />
                    {linkStatus === "executing"
                      ? t`Linking...`
                      : t`Link to ${existingWorkspace.teamName}`}
                  </Button>
                  <button
                    type="button"
                    className="text-xs text-muted-foreground underline underline-offset-4"
                    onClick={() => {
                      if (authUrl) {
                        redirectToSafeUrl(authUrl, { allowExternal: true });
                      }
                    }}
                  >
                    <Trans>Install manually</Trans>
                  </button>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={connectingSlack || isLoading}
                  onClick={handleConnectSlack}
                >
                  <MessagesSquareIcon className="mr-2 h-4 w-4" />
                  {connectingSlack ? t`Connecting...` : t`Connect Slack`}
                </Button>
              ))}

            {!hasTeams && teamsAvailable && (
              <Button
                variant="outline"
                size="sm"
                disabled={linkCodeStatus === "executing"}
                onClick={() => handleCreateLinkCode("TEAMS")}
              >
                <MessageCircleIcon className="mr-2 h-4 w-4" />
                <Trans>Connect Teams</Trans>
              </Button>
            )}

            {!hasTelegram && telegramAvailable && (
              <Button
                variant="outline"
                size="sm"
                disabled={linkCodeStatus === "executing"}
                onClick={() => handleCreateLinkCode("TELEGRAM")}
              >
                <SendIcon className="mr-2 h-4 w-4" />
                <Trans>Connect Telegram</Trans>
              </Button>
            )}
          </div>
        </ItemActions>
      </Item>
      <LoadingContent loading={isLoading} error={error} loadingComponent={null}>
        {connectedChannels.length > 0 && (
          <div className="space-y-2 px-4 pb-3">
            {connectedChannels.map((channel) => (
              <ConnectedChannelRow
                key={channel.id}
                channel={channel}
                emailAccountId={emailAccountId}
                onUpdate={mutateChannels}
              />
            ))}
          </div>
        )}
      </LoadingContent>
      {chatReadEnabled && (
        <ChatReadConnections emailAccountId={emailAccountId} />
      )}
      <MessagingConnectCodeDialog
        open={Boolean(linkCodeDialog)}
        provider={linkCodeDialog?.provider ?? null}
        code={linkCodeDialog?.code ?? null}
        botUrl={linkCodeDialog?.botUrl ?? null}
        onOpenChange={(open) => {
          if (!open) setLinkCodeDialog(null);
        }}
      />
    </>
  );
}

function ConnectedChannelRow({
  channel,
  emailAccountId,
  onUpdate,
}: {
  channel: {
    id: string;
    provider: MessagingProvider;
    teamName: string | null;
    canSendAsDm: boolean;
    destinations: {
      ruleNotifications: {
        targetId: string | null;
        targetLabel: string | null;
        isDm: boolean;
      };
    };
  };
  emailAccountId: string;
  onUpdate: () => void;
}) {
  const { t } = useLingui();
  const config = PROVIDER_CONFIG[channel.provider];
  const Icon = config?.icon ?? MessageSquareIcon;
  const isSlackChannel = channel.provider === "SLACK";

  const { execute: executeDisconnect, status: disconnectStatus } = useAction(
    disconnectChannelAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        const providerName = config?.name ?? channel.provider;
        toastSuccess({
          description: t`${providerName} disconnected`,
        });
        onUpdate();
      },
      onError: (error) => {
        toastError({
          description: getActionErrorMessage(
            error.error,
            t`Failed to disconnect`,
          ),
        });
      },
    },
  );

  return (
    <div className="flex items-center justify-between rounded-md border bg-muted/30 px-3 py-2">
      <div className="flex items-center gap-2 text-sm">
        <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span>
          {config?.name ?? channel.provider}
          {channel.teamName && (
            <span className="text-muted-foreground">
              {" "}
              &middot; {channel.teamName}
            </span>
          )}
        </span>

        {isSlackChannel && (
          <SlackNotificationTargetSelect
            emailAccountId={emailAccountId}
            messagingChannelId={channel.id}
            purpose={MessagingRoutePurpose.RULE_NOTIFICATIONS}
            targetId={channel.destinations.ruleNotifications.targetId}
            targetLabel={channel.destinations.ruleNotifications.targetLabel}
            isDm={channel.destinations.ruleNotifications.isDm}
            canSendAsDm={channel.canSendAsDm}
            onUpdate={onUpdate}
            className="h-7 w-auto gap-1 border-none bg-transparent px-1.5 text-xs text-muted-foreground shadow-none hover:bg-muted"
          />
        )}
      </div>

      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="destructiveGhost"
              size="iconXs"
              disabled={disconnectStatus === "executing"}
              onClick={() => executeDisconnect({ channelId: channel.id })}
            >
              <XIcon className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            <Trans>Disconnect</Trans>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
}

function MessagingConnectCodeDialog({
  open,
  provider,
  code,
  botUrl,
  onOpenChange,
}: {
  open: boolean;
  provider: LinkableMessagingProvider | null;
  code: string | null;
  botUrl?: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  if (!provider || !code) return null;

  const providerName = getProviderDisplayName(provider);
  const command = `/connect ${code}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Connect {providerName}</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Send this command in a direct message with the {BRAND_NAME} bot on{" "}
              {providerName}. The code is one-time use and expires in 10
              minutes.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <div className="text-xs text-muted-foreground">
            <Trans>Command</Trans>
          </div>
          <CopyInput value={command} />
        </div>
        {provider === "TELEGRAM" && botUrl && (
          <div className="pt-1">
            <Button asChild size="sm">
              <a href={botUrl} target="_blank" rel="noopener noreferrer">
                <Trans>Open Telegram bot</Trans>
              </a>
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function getProviderDisplayName(provider: LinkableMessagingProvider): string {
  if (provider === "TEAMS") return "Teams";
  return "Telegram";
}

export function useSlackNotifications({
  enabled,
  onSlackConnected,
}: {
  enabled: boolean;
  onSlackConnected?: (emailAccountId: string | null) => void;
}) {
  const { i18n, t } = useLingui();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const handled = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    if (handled.current) return;

    const message = searchParams.get("message");
    const error = searchParams.get("error");
    const errorReason = searchParams.get("error_reason");
    const errorDetail = searchParams.get("error_detail");
    const resolvedReason = resolveSlackErrorReason(errorReason, errorDetail);

    if (!message && !error && !errorReason && !errorDetail) return;

    handled.current = true;

    if (message === "slack_connected") {
      onSlackConnected?.(searchParams.get("slack_email_account_id"));
      toastSuccess({
        title: t`Slack connected`,
        description: t`Next, open Channels to choose where Slack messages go.`,
      });
    }
    if (message === "processing") {
      toastInfo({
        title: t`Slack connection in progress`,
        description: t`Slack is still finalizing your connection. Please refresh in a moment.`,
      });
    }

    if (error === "connection_failed" || errorDetail) {
      const description = appendSlackConnectionFailureDetails({
        description: i18n._(
          getSlackConnectionFailedDescription(resolvedReason),
        ),
        errorReason,
        errorDetail,
        i18n,
      });

      toastError({
        title: t`Slack connection failed`,
        description,
      });
    }

    const preserved = new URLSearchParams();
    for (const [key, value] of searchParams.entries()) {
      if (
        key !== "message" &&
        key !== "error" &&
        key !== "error_reason" &&
        key !== "error_detail" &&
        key !== "slack_email_account_id"
      ) {
        preserved.set(key, value);
      }
    }
    const qs = preserved.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  }, [enabled, onSlackConnected, pathname, router, searchParams, i18n, t]);
}

function getSlackConnectionFailedDescription(resolvedReason: string | null) {
  if (resolvedReason === "oauth_invalid_team_for_non_distributed_app") {
    return msg`This Slack app is not distributed to every workspace yet. Use the currently supported workspace or contact support.`;
  }

  if (resolvedReason === "oauth_invalid_code") {
    return msg`Slack returned an invalid or expired code. Please try connecting again.`;
  }

  if (
    resolvedReason === "missing_code" ||
    resolvedReason === "missing_state" ||
    resolvedReason === "invalid_state" ||
    resolvedReason === "invalid_state_format"
  ) {
    return msg`Slack session validation failed. Please try connecting again.`;
  }

  return msg`We couldn't complete the Slack connection. Please try again.`;
}

function appendSlackConnectionFailureDetails({
  description,
  errorReason,
  errorDetail,
  i18n,
}: {
  description: string;
  errorReason: string | null;
  errorDetail: string | null;
  i18n: I18n;
}): string {
  const details = formatSlackConnectionFailureDetails(errorReason, errorDetail);

  if (!details) {
    return description;
  }

  return i18n._(msg`${description} Details: ${details}`);
}

function formatSlackConnectionFailureDetails(
  errorReason: string | null,
  errorDetail: string | null,
): string | null {
  const parts = [
    errorReason &&
      `reason ${sanitizeSlackConnectionFailureDetail(errorReason)}`,
    errorDetail &&
      `detail ${sanitizeSlackConnectionFailureDetail(errorDetail)}`,
  ].filter(Boolean);

  return parts.length ? parts.join("; ") : null;
}

function sanitizeSlackConnectionFailureDetail(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 160);
}

function resolveSlackErrorReason(
  errorReason: string | null,
  errorDetail: string | null,
): string | null {
  if (errorReason) return errorReason;
  if (!errorDetail) return null;

  const normalized = errorDetail.toLowerCase();

  if (normalized.includes("invalid_code")) {
    return "oauth_invalid_code";
  }
  if (normalized.includes("invalid_team_for_non_distributed_app")) {
    return "oauth_invalid_team_for_non_distributed_app";
  }
  if (normalized.includes("invalid_state_format")) {
    return "invalid_state_format";
  }
  if (normalized.includes("invalid_state")) {
    return "invalid_state";
  }
  if (normalized.includes("missing_state")) {
    return "missing_state";
  }
  if (normalized.includes("missing_code")) {
    return "missing_code";
  }

  return null;
}

/**
 * The opt-in, read-only chat connection. Separate from the notification bot
 * above: it has its own OAuth consent, its own scopes and its own rows, and
 * connecting or disconnecting it never touches a `MessagingChannel`.
 */
function ChatReadConnections({ emailAccountId }: { emailAccountId: string }) {
  const { t } = useLingui();
  const [connecting, setConnecting] = useState<"SLACK" | "TEAMS" | null>(null);

  const { data, mutate } = useSWR(
    ["chat-read-connections", emailAccountId],
    async () => {
      const response = await fetchWithAccount({
        url: "/api/chat-read/connections",
        emailAccountId,
      });
      if (!response.ok) throw new Error("Failed to load chat connections");
      return (await response.json()) as GetChatReadConnectionsResponse;
    },
  );

  const { execute: executeDisconnect, status: disconnectStatus } = useAction(
    disconnectChatReadAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        toastSuccess({ description: t`Chat connection removed` });
        mutate();
      },
      onError: (error) => {
        toastError({
          description: getActionErrorMessage(
            error.error,
            t`Failed to disconnect`,
          ),
        });
      },
    },
  );

  const { execute: executeSync, status: syncStatus } = useAction(
    syncChatReadAction.bind(null, emailAccountId),
    {
      onSuccess: ({ data: synced }) => {
        toastSuccess({
          description: t`Synced ${synced?.conversations ?? 0} conversations`,
        });
        mutate();
      },
      onError: (error) => {
        toastError({
          description: getActionErrorMessage(error.error, t`Sync failed`),
        });
      },
    },
  );

  const connect = async (provider: "SLACK" | "TEAMS") => {
    setConnecting(provider);
    try {
      const response = await fetchWithAccount({
        url: `/api/chat-read/${provider === "SLACK" ? "slack" : "teams"}/auth-url`,
        emailAccountId,
      });
      if (!response.ok) throw new Error("Failed to start chat connection");
      const payload = (await response.json()) as
        | GetChatReadSlackAuthUrlResponse
        | GetChatReadTeamsAuthUrlResponse;
      redirectToSafeUrl(payload.url, { allowExternal: true });
    } catch (error) {
      captureException(error, { extra: { context: "chat read OAuth" } });
      toastError({ description: t`Failed to start the connection` });
      setConnecting(null);
    }
  };

  const available = data?.availableProviders ?? [];
  const connections = data?.connections ?? [];

  return (
    <LoadingContent loading={!data} error={undefined} loadingComponent={null}>
      <div className="space-y-2 px-4 pb-3">
        {available.map((provider) => {
          const connection = connections.find(
            (candidate) =>
              candidate.provider === provider && candidate.isConnected,
          );
          const name = provider === "SLACK" ? "Slack" : "Teams";
          const Icon =
            provider === "SLACK" ? MessagesSquareIcon : MessageCircleIcon;

          return (
            <div
              key={provider}
              className="flex items-center justify-between rounded-md border bg-muted/30 px-3 py-2"
            >
              <div className="flex min-w-0 items-center gap-2 text-sm">
                <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  {provider === "SLACK"
                    ? t`Show my Slack conversations in the inbox`
                    : t`Show my Teams chats in the inbox`}
                  {connection?.workspaceName && (
                    <span className="text-muted-foreground">
                      {" "}
                      &middot; {connection.workspaceName}
                    </span>
                  )}
                  <span className="block text-xs text-muted-foreground">
                    <Trans>
                      Read-only. Nothing is sent, edited or deleted.
                    </Trans>
                  </span>
                </span>
              </div>

              {connection ? (
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={syncStatus === "executing"}
                    onClick={() => executeSync({ provider })}
                  >
                    {syncStatus === "executing" ? t`Syncing...` : t`Sync now`}
                  </Button>
                  <Button
                    variant="destructiveGhost"
                    size="xs"
                    disabled={disconnectStatus === "executing"}
                    onClick={() => executeDisconnect({ provider })}
                  >
                    <Trans>Disconnect</Trans>
                  </Button>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="xs"
                  className="shrink-0"
                  disabled={connecting === provider}
                  onClick={() => connect(provider)}
                >
                  {connecting === provider
                    ? t`Connecting...`
                    : t`Connect ${name}`}
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </LoadingContent>
  );
}
