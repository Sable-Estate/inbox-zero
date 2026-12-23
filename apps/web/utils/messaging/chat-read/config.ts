import { env } from "@/env";

/**
 * Configuration for the read-only chat connection. These credentials are
 * separate from the notification bot's (`SLACK_CLIENT_ID`, `TEAMS_BOT_APP_ID`):
 * connecting this feature never reads or writes the bot's install.
 */

export function isChatReadEnabled(): boolean {
  return env.NEXT_PUBLIC_CHAT_READ_ENABLED === true;
}

export type SlackChatReadConfig = {
  clientId: string;
  clientSecret: string;
  signingSecret: string;
};

export function getSlackChatReadConfig(): SlackChatReadConfig | null {
  const clientId = env.CHAT_READ_SLACK_CLIENT_ID;
  const clientSecret = env.CHAT_READ_SLACK_CLIENT_SECRET;
  const signingSecret = env.CHAT_READ_SLACK_SIGNING_SECRET;
  if (!clientId || !clientSecret || !signingSecret) return null;
  return { clientId, clientSecret, signingSecret };
}

export type TeamsChatReadConfig = {
  clientId: string;
  clientSecret: string;
  tenantId?: string;
  notificationSecret: string;
};

export function getTeamsChatReadConfig(): TeamsChatReadConfig | null {
  const clientId = env.CHAT_READ_TEAMS_CLIENT_ID;
  const clientSecret = env.CHAT_READ_TEAMS_CLIENT_SECRET;
  const notificationSecret = env.CHAT_READ_TEAMS_NOTIFICATION_SECRET;
  if (!clientId || !clientSecret || !notificationSecret) return null;
  return {
    clientId,
    clientSecret,
    tenantId: env.CHAT_READ_TEAMS_TENANT_ID || undefined,
    notificationSecret,
  };
}

function webhookBaseUrl(): string {
  return env.WEBHOOK_URL || env.NEXT_PUBLIC_BASE_URL;
}

export function chatReadSlackRedirectUri(): string {
  return `${webhookBaseUrl()}/api/chat-read/slack/callback`;
}

export function chatReadTeamsRedirectUri(): string {
  return `${webhookBaseUrl()}/api/chat-read/teams/callback`;
}

/** The URL registered in the Azure app for Graph change notifications. */
export function chatReadTeamsNotificationUrl(): string {
  return `${webhookBaseUrl()}/api/chat-read/teams/notifications`;
}

export function chatReadSettingsUrl(emailAccountId: string): string {
  return `${env.NEXT_PUBLIC_BASE_URL}/${emailAccountId}/settings`;
}
