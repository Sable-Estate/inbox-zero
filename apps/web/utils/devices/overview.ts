import prisma from "@/utils/prisma";
import { listMcpConnections } from "@/utils/mcp/connections";
import { listSignedInDevices } from "@/utils/devices/sessions";

export type ConnectionKind =
  | "mailbox"
  | "chat"
  | "channel"
  | "calendar"
  | "drive"
  | "storage"
  | "tool";

export type ConnectionRow = {
  kind: ConnectionKind;
  /** Row id of the person's own connection, or the provider for chats and storage. */
  id: string;
  provider: string | null;
  emailAccountId: string;
  mailboxEmail: string;
  isPrimaryMailbox: boolean;
  name: string;
  address: string | null;
  status: "connected" | "needs-linking";
  reconnectPath: string | null;
};

// Everything is read by the signed-in person's own id; no id from the browser
// widens it. Tokens and secrets are never selected.
export async function getDevicesOverview({
  userId,
  currentSessionId,
  emailOtp,
}: {
  userId: string;
  currentSessionId: string | null;
  emailOtp: boolean;
}) {
  const [devices, aiApps, accessKeys, mailboxes] = await Promise.all([
    listSignedInDevices({ userId, currentSessionId }),
    listMcpConnections(userId),
    prisma.apiKey.findMany({
      where: {
        userId,
        isActive: true,
        emailAccountId: { not: null },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: { id: true, name: true, emailAccountId: true },
      orderBy: { createdAt: "desc" },
    }),
    prisma.emailAccount.findMany({
      where: { userId },
      select: {
        id: true,
        email: true,
        user: { select: { email: true } },
        account: { select: { provider: true, disconnectedAt: true } },
        calendarConnections: {
          select: { id: true, provider: true, email: true, isConnected: true },
        },
        driveConnections: {
          select: { id: true, provider: true, email: true, isConnected: true },
        },
        storageConnections: {
          select: { id: true, provider: true, email: true, isConnected: true },
        },
        chatReadConnections: {
          select: {
            id: true,
            provider: true,
            workspaceName: true,
            isConnected: true,
          },
        },
        messagingChannels: {
          where: { isConnected: true },
          select: { id: true, provider: true, teamName: true },
        },
        mcpConnections: {
          select: { id: true, name: true, isActive: true },
        },
      },
      orderBy: [
        { sortOrder: { sort: "asc", nulls: "last" } },
        { createdAt: "asc" },
      ],
    }),
  ]);

  const emailByMailbox = new Map(mailboxes.map((m) => [m.id, m.email]));

  const connections = mailboxes.flatMap((mailbox): ConnectionRow[] => {
    const base = {
      emailAccountId: mailbox.id,
      mailboxEmail: mailbox.email,
      isPrimaryMailbox: mailbox.user.email === mailbox.email,
    };
    const status = (isConnected: boolean) =>
      isConnected ? ("connected" as const) : ("needs-linking" as const);

    return [
      {
        ...base,
        kind: "mailbox",
        id: mailbox.id,
        provider: mailbox.account.provider,
        name: mailbox.account.provider === "microsoft" ? "Outlook" : "Gmail",
        address: mailbox.email,
        status: status(!mailbox.account.disconnectedAt),
        reconnectPath: `/${mailbox.id}/permissions/consent`,
      },
      ...mailbox.chatReadConnections.map(
        (row): ConnectionRow => ({
          ...base,
          kind: "chat",
          id: row.id,
          provider: row.provider,
          name:
            row.provider === "TEAMS" ? "Microsoft Teams chats" : "Slack chats",
          address: row.workspaceName,
          status: status(row.isConnected),
          reconnectPath: `/${mailbox.id}/settings`,
        }),
      ),
      ...mailbox.messagingChannels.map(
        (row): ConnectionRow => ({
          ...base,
          kind: "channel",
          id: row.id,
          provider: row.provider,
          name: channelNames[row.provider],
          address: row.teamName,
          status: "connected",
          reconnectPath: `/${mailbox.id}/channels`,
        }),
      ),
      ...mailbox.calendarConnections.map(
        (row): ConnectionRow => ({
          ...base,
          kind: "calendar",
          id: row.id,
          provider: row.provider,
          name:
            row.provider === "microsoft"
              ? "Outlook Calendar"
              : "Google Calendar",
          address: row.email,
          status: status(row.isConnected),
          reconnectPath: `/${mailbox.id}/calendars`,
        }),
      ),
      ...mailbox.driveConnections.map(
        (row): ConnectionRow => ({
          ...base,
          kind: "drive",
          id: row.id,
          provider: row.provider,
          name: row.provider === "microsoft" ? "OneDrive" : "Google Drive",
          address: row.email,
          status: status(row.isConnected),
          reconnectPath: `/${mailbox.id}/drive`,
        }),
      ),
      ...mailbox.storageConnections.map(
        (row): ConnectionRow => ({
          ...base,
          kind: "storage",
          id: row.id,
          provider: row.provider,
          name: row.provider === "box" ? "Box" : "Dropbox",
          address: row.email,
          status: status(row.isConnected),
          reconnectPath: `/${mailbox.id}/storage`,
        }),
      ),
      ...mailbox.mcpConnections.map(
        (row): ConnectionRow => ({
          ...base,
          kind: "tool",
          id: row.id,
          provider: null,
          name: row.name,
          address: null,
          status: status(row.isActive),
          reconnectPath: `/${mailbox.id}/integrations`,
        }),
      ),
    ];
  });

  return {
    // Someone signed in by email code can't change AI apps and access keys.
    canManageAiApps: !emailOtp,
    devices: devices.map((device) => ({
      ...device,
      signedInAt: device.signedInAt.toISOString(),
    })),
    aiApps: aiApps.map((app) => ({
      id: app.clientId,
      // listMcpConnections names an unnamed app with an internal term.
      name: app.name === "MCP application" ? "AI app" : app.name,
    })),
    accessKeys: accessKeys.flatMap((key) =>
      key.emailAccountId && emailByMailbox.has(key.emailAccountId)
        ? [
            {
              id: key.id,
              name: key.name,
              emailAccountId: key.emailAccountId,
            },
          ]
        : [],
    ),
    connections,
  };
}

const channelNames = {
  SLACK: "Slack notices",
  TEAMS: "Microsoft Teams notices",
  TELEGRAM: "Telegram notices",
} as const;
