import { z } from "zod";
import { ChatReadProvider } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { validateSlackWebhookRequest } from "@/utils/messaging/providers/slack/verify-signature";
import { TEAMS_SUBSCRIPTION_TTL_MINUTES } from "./constants";
import { createSlackChatReadClient } from "./slack-client";
import {
  findRememberedSenderName,
  recomputeUnreadCount,
  upsertChatConversations,
} from "./store";
import { ingestLiveChatMessage, stripTeamsHtml } from "./sync";
import { createTeamsClientForConnection } from "./teams-token";
import type { GraphChatMessage, TeamsChatReadClient } from "./teams-client";

export type WebhookResponse =
  | { status: number; body?: unknown; contentType?: string }
  | { status: number; body?: unknown; contentType?: string; ignored: string };

/** Slack event types the read connection cares about. */
const SLACK_MESSAGE_EVENTS = new Set([
  "message",
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
]);

const SLACK_CONVERSATION_META_EVENTS = new Set([
  "channel_created",
  "channel_rename",
  "channel_archive",
  "channel_unarchive",
  "group_open",
  "group_rename",
  "im_created",
  "mpim_joined",
]);

type SlackConnection = {
  id: string;
  providerUserId: string | null;
  accessToken: string | null;
};

const slackEventEnvelopeSchema = z.union([
  z.object({
    type: z.literal("url_verification"),
    challenge: z.string(),
  }),
  z.object({
    type: z.literal("event_callback"),
    team_id: z.string().optional(),
    authorizations: z
      .array(
        z.object({
          team_id: z.string().nullish(),
          user_id: z.string().nullish(),
        }),
      )
      .optional(),
    event: z.record(z.string(), z.unknown()),
  }),
]);

/**
 * Handles a Slack Events API delivery for the read connection.
 *
 * The signature is verified **before any database read**, so a forged request
 * cannot even enumerate which workspaces are connected. A bad or stale
 * signature is a 401 with no work done.
 *
 * An event is stored only for connected people who are in that conversation:
 * the person the event's `authorizations` names, a person whose stored member
 * list includes them, or a person Slack confirms with their own link. If Slack
 * does not answer, nothing is stored; the regular sync brings it later.
 */
export async function handleChatReadSlackEvent(input: {
  rawBody: string;
  timestamp: string;
  signature: string;
  signingSecret: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
}): Promise<WebhookResponse> {
  const validation = validateSlackWebhookRequest({
    signingSecret: input.signingSecret,
    timestamp: input.timestamp,
    body: input.rawBody,
    signature: input.signature,
  });

  if (!validation.valid) {
    input.logger.warn("Chat read Slack event refused", {
      reason: validation.reason,
    });
    return {
      status: 401,
      body: { error: validation.reason },
      ignored: validation.reason,
    };
  }

  const payload = parseSlackPayload(input.rawBody);
  if (!payload) {
    return { status: 400, body: { error: "invalid_payload" } };
  }

  if (payload.type === "url_verification") {
    return { status: 200, body: { challenge: payload.challenge } };
  }

  const teamId =
    payload.team_id ?? payload.authorizations?.[0]?.team_id ?? undefined;
  if (!teamId) {
    return { status: 200, body: { ok: true }, ignored: "no_team_id" };
  }

  const connections = await prisma.chatReadConnection.findMany({
    where: {
      provider: ChatReadProvider.SLACK,
      workspaceId: teamId,
      isConnected: true,
    },
    select: { id: true, providerUserId: true, accessToken: true },
  });

  // A workspace with no read connection is the bot's business, not ours.
  if (connections.length === 0) {
    return { status: 200, body: { ok: true }, ignored: "no_read_connection" };
  }

  const event = payload.event;
  const eventType = typeof event.type === "string" ? event.type : "";
  const authorizedUserIds = new Set(
    (payload.authorizations ?? []).flatMap((authorization) =>
      authorization.user_id ? [authorization.user_id] : [],
    ),
  );

  if (SLACK_MESSAGE_EVENTS.has(eventType)) {
    return handleSlackMessageEvent({
      connections,
      authorizedUserIds,
      event,
      logger: input.logger,
      fetchImpl: input.fetchImpl,
    });
  }

  if (SLACK_CONVERSATION_META_EVENTS.has(eventType)) {
    await handleSlackConversationMetaEvent({
      connections,
      authorizedUserIds,
      event,
    });
    return { status: 200, body: { ok: true } };
  }

  if (
    eventType === "member_joined_channel" ||
    eventType === "member_left_channel"
  ) {
    await handleSlackMembershipEvent({ connections, event });
    return { status: 200, body: { ok: true } };
  }

  return { status: 200, body: { ok: true }, ignored: "unhandled_event" };
}

async function handleSlackMessageEvent(input: {
  connections: SlackConnection[];
  authorizedUserIds: Set<string>;
  event: Record<string, unknown>;
  logger: Logger;
  fetchImpl?: typeof fetch;
}): Promise<WebhookResponse> {
  const { event, logger } = input;
  const subtype = typeof event.subtype === "string" ? event.subtype : undefined;
  const channel = typeof event.channel === "string" ? event.channel : undefined;

  if (subtype === "message_deleted") {
    const deletedTs =
      typeof event.deleted_ts === "string" ? event.deleted_ts : undefined;
    if (!channel || !deletedTs) {
      return { status: 200, body: { ok: true }, ignored: "incomplete_event" };
    }
    const removed = await removeHeldMessage({
      connections: input.connections,
      channel,
      providerMessageId: deletedTs,
    });
    return { status: 200, body: { ok: true, removed } };
  }

  if (subtype === "message_changed") {
    const edited = event.message as
      | { ts?: unknown; text?: unknown }
      | undefined;
    if (!channel || typeof edited?.ts !== "string") {
      return { status: 200, body: { ok: true }, ignored: "incomplete_event" };
    }
    if (typeof edited.text !== "string") {
      return { status: 200, body: { ok: true, updated: 0 } };
    }
    const memberConnections = [];
    for (const connection of input.connections) {
      const membership = await slackMembership({
        connection,
        channel,
        authorizedUserIds: input.authorizedUserIds,
        slack: { fetchImpl: input.fetchImpl, logger },
      });
      if (membership === "member") memberConnections.push(connection);
    }
    const updated = await updateHeldMessageText({
      connections: memberConnections,
      channel,
      providerMessageId: edited.ts,
      text: edited.text,
    });
    return { status: 200, body: { ok: true, updated } };
  }

  const ts = typeof event.ts === "string" ? event.ts : undefined;
  if (!ts || !channel) {
    return { status: 200, body: { ok: true }, ignored: "incomplete_event" };
  }

  const sentAt = slackTimestamp(ts);
  const senderId = typeof event.user === "string" ? event.user : null;

  let stored = 0;
  for (const connection of input.connections) {
    const membership = await slackMembership({
      connection,
      channel,
      authorizedUserIds: input.authorizedUserIds,
      slack: { fetchImpl: input.fetchImpl, logger },
    });
    if (membership !== "member") continue;

    const senderName = senderId
      ? await resolveSlackSenderName({
          connectionId: connection.id,
          senderId,
          accessToken: connection.accessToken,
          fetchImpl: input.fetchImpl,
        })
      : null;

    const result = await ingestLiveChatMessage({
      connectionId: connection.id,
      providerConversationId: channel,
      message: {
        providerMessageId: ts,
        senderId,
        senderName,
        sentAt,
        text: typeof event.text === "string" ? event.text : "",
        permalink: null,
        threadId:
          typeof event.thread_ts === "string" && event.thread_ts !== ts
            ? event.thread_ts
            : null,
        // A live message is new, so it is unread unless it is the owner's own.
        isRead: Boolean(senderId) && senderId === connection.providerUserId,
      },
      kind: slackEventKind(channel, event),
      participantIds: [
        ...new Set(
          [senderId, connection.providerUserId].filter((id): id is string =>
            Boolean(id),
          ),
        ),
      ],
      logger,
    });
    if (result.stored) stored += 1;
  }

  return { status: 200, body: { ok: true, stored } };
}

async function handleSlackConversationMetaEvent(input: {
  connections: SlackConnection[];
  authorizedUserIds: Set<string>;
  event: Record<string, unknown>;
}): Promise<void> {
  const { event } = input;
  const channel =
    (event.channel as { id?: unknown } | undefined)?.id ?? event.channel;
  if (typeof channel !== "string") return;
  const name =
    (event.channel as { name?: unknown } | undefined)?.name ?? event.name;

  for (const connection of input.connections) {
    const membership = await slackMembership({
      connection,
      channel,
      authorizedUserIds: input.authorizedUserIds,
    });
    if (membership !== "member") continue;

    await prisma.chatReadConversation.updateMany({
      where: { connectionId: connection.id, providerConversationId: channel },
      data: {
        ...(typeof name === "string" ? { name } : {}),
        ...(event.type === "channel_archive" ? { isOpen: false } : {}),
        ...(event.type === "channel_unarchive" || event.type === "group_open"
          ? { isOpen: true }
          : {}),
      },
    });
  }
}

/** Keeps each person's stored member list for the conversation current. */
async function handleSlackMembershipEvent(input: {
  connections: SlackConnection[];
  event: Record<string, unknown>;
}): Promise<void> {
  const { event } = input;
  const channel = typeof event.channel === "string" ? event.channel : undefined;
  const userId = typeof event.user === "string" ? event.user : undefined;
  if (!channel || !userId) return;
  const joined = event.type === "member_joined_channel";

  for (const connection of input.connections) {
    const conversation = await findStoredConversation(connection.id, channel);
    if (!conversation) {
      // The first sync has not seen this channel for this person yet; it adds
      // the channel itself. Only the person's own join is worth a row now.
      if (joined && connection.providerUserId === userId) {
        await upsertChatConversations(connection.id, [
          {
            providerConversationId: channel,
            name: null,
            kind: slackEventKind(channel, event),
            participantIds: [userId],
          },
        ]);
      }
      continue;
    }

    const others = conversation.participantIds.filter((id) => id !== userId);
    await prisma.chatReadConversation.update({
      where: { id: conversation.id },
      data: { participantIds: joined ? [...others, userId] : others },
    });
  }
}

/**
 * Without `slack`, only the event's own authorizations and the stored member
 * list are used. With it, a person not named there is asked about once with
 * their own Slack link, and a "member" answer is kept on the stored
 * conversation. If Slack does not answer, nothing is stored and the next sync
 * fills it in.
 */
async function slackMembership(input: {
  connection: SlackConnection;
  channel: string;
  authorizedUserIds: Set<string>;
  slack?: { fetchImpl?: typeof fetch; logger: Logger };
}): Promise<"member" | "not_member"> {
  const { connection, slack } = input;
  const ownerId = connection.providerUserId;
  if (!ownerId) return "not_member";
  if (input.authorizedUserIds.has(ownerId)) return "member";

  const conversation = await findStoredConversation(
    connection.id,
    input.channel,
  );
  if (conversation?.participantIds.includes(ownerId)) return "member";
  if (!slack || !connection.accessToken) return "not_member";

  try {
    const answer = await createSlackChatReadClient({
      userToken: connection.accessToken,
      fetchImpl: slack.fetchImpl,
    }).isMemberOf(input.channel);
    if (answer === "not_member") return "not_member";
  } catch (error) {
    slack.logger.warn("Slack membership check failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "not_member";
  }

  if (conversation) {
    await prisma.chatReadConversation.update({
      where: { id: conversation.id },
      data: { participantIds: [...conversation.participantIds, ownerId] },
    });
  }
  return "member";
}

/**
 * The sender's display name for a live message: this connection's own stored
 * history first (no call at all), else one `users.info` call. The call only
 * ever happens once per sender per connection, because the name it returns
 * becomes a stored message, which the next live message from the same sender
 * finds in the first lookup.
 */
async function resolveSlackSenderName(input: {
  connectionId: string;
  senderId: string;
  accessToken: string | null;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const remembered = await findRememberedSenderName({
    connectionId: input.connectionId,
    senderId: input.senderId,
  });
  if (remembered) return remembered;
  if (!input.accessToken) return null;

  return createSlackChatReadClient({
    userToken: input.accessToken,
    fetchImpl: input.fetchImpl,
  }).getUserName(input.senderId);
}

async function findStoredConversation(
  connectionId: string,
  providerConversationId: string,
) {
  return prisma.chatReadConversation.findUnique({
    where: {
      connectionId_providerConversationId: {
        connectionId,
        providerConversationId,
      },
    },
    select: { id: true, participantIds: true },
  });
}

async function updateHeldMessageText(input: {
  connections: SlackConnection[];
  channel: string;
  providerMessageId: string;
  text: string;
}): Promise<number> {
  let updated = 0;
  for (const connection of input.connections) {
    const result = await prisma.chatReadMessage.updateMany({
      where: {
        connectionId: connection.id,
        providerMessageId: input.providerMessageId,
        conversation: { providerConversationId: input.channel },
      },
      data: { text: input.text },
    });
    updated += result.count;
  }
  return updated;
}

async function removeHeldMessage(input: {
  connections: SlackConnection[];
  channel: string;
  providerMessageId: string;
}): Promise<number> {
  let removed = 0;
  for (const connection of input.connections) {
    const held = await prisma.chatReadMessage.findFirst({
      where: {
        connectionId: connection.id,
        providerMessageId: input.providerMessageId,
        conversation: { providerConversationId: input.channel },
      },
      select: { id: true, conversationId: true },
    });
    if (!held) continue;

    await prisma.chatReadMessage.deleteMany({ where: { id: held.id } });
    await recomputeUnreadCount(held.conversationId);
    removed += 1;
  }
  return removed;
}

/** Teams' `changeType: "deleted"` equivalent of `removeHeldMessage`: one connection, no fetch needed. */
async function removeHeldTeamsMessage(input: {
  connectionId: string;
  providerMessageId: string;
}): Promise<boolean> {
  const held = await prisma.chatReadMessage.findFirst({
    where: {
      connectionId: input.connectionId,
      providerMessageId: input.providerMessageId,
    },
    select: { id: true, conversationId: true },
  });
  if (!held) return false;

  await prisma.chatReadMessage.deleteMany({ where: { id: held.id } });
  await recomputeUnreadCount(held.conversationId);
  return true;
}

function slackEventKind(
  channel: string,
  event: Record<string, unknown>,
): "DM" | "GROUP_DM" | "CHANNEL" {
  if (channel.startsWith("D")) return "DM";
  if (channel.startsWith("G")) {
    return event.channel_type === "mpim" ? "GROUP_DM" : "CHANNEL";
  }
  return "CHANNEL";
}

function parseSlackPayload(rawBody: string) {
  const trimmed = rawBody.trim();

  // Slack sends JSON for the Events API and form-encoded for interactivity.
  if (trimmed.startsWith("{")) {
    const parsed = slackEventEnvelopeSchema.safeParse(JSON.parse(trimmed));
    return parsed.success ? parsed.data : null;
  }

  const form = new URLSearchParams(trimmed);
  const payload = form.get("payload");
  if (!payload) return null;
  const parsed = slackEventEnvelopeSchema.safeParse(JSON.parse(payload));
  return parsed.success ? parsed.data : null;
}

function slackTimestamp(ts: string): Date {
  const seconds = Number.parseFloat(ts);
  return Number.isFinite(seconds) ? new Date(seconds * 1000) : new Date();
}

const graphNotificationSchema = z.object({
  value: z
    .array(
      z.object({
        subscriptionId: z.string(),
        clientState: z.string().optional(),
        changeType: z.string().optional(),
        resource: z.string(),
        resourceData: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
  validationToken: z.string().optional(),
});

/** Builds the Teams client for a notification's connection. Overridable in tests, which otherwise have no real Graph credentials to refresh a token with. */
export type TeamsNotificationClientFactory = (
  connection: TeamsConnection,
  logger: Logger,
) => Promise<TeamsChatReadClient | null>;

/**
 * Handles a Graph change notification for Teams chats.
 *
 * Two shapes arrive. A `validationToken` is the handshake: the route must reply
 * 202 with that exact token as plain text, and only when the request carries our
 * own `clientState` secret — an unknown caller gets 404 and no echo. A content
 * notification is accepted only when its `clientState` matches and its
 * `subscriptionId` or `resource` resolves to a live connection, so a replayed or
 * foreign notification can never write into somebody's inbox.
 *
 * A chat can belong to several connected people, each with their own
 * subscription, so one notification is handled for every connection that has
 * this chat — not just the one whose subscription id happens to be the
 * connection's most recently stored one. Each connection's own sign-in and
 * fetch runs independently: one failing never stops the others.
 *
 * `created`/`updated` fetch the message at once (Graph's notification carries
 * only the id) and store its real text, sender and time. A `created` for a
 * message a connection already holds makes no second call — but `updated`
 * always re-fetches, since the edited text is the point of it. When the fetch
 * fails, nothing empty is stored: the conversation is flagged `pendingFetch`
 * instead (created fresh when this chat has no row yet for this connection),
 * and `maintainTeamsChatRead`'s next run re-syncs it. `deleted` needs no
 * fetch — the stored row is simply removed.
 */
export async function handleTeamsChatNotification(input: {
  json: unknown;
  clientStateSecret: string;
  queryClientState: string | null;
  logger: Logger;
  createClient?: TeamsNotificationClientFactory;
}): Promise<WebhookResponse> {
  const parsed = graphNotificationSchema.safeParse(input.json);
  if (!parsed.success) {
    return { status: 400, body: { error: "invalid_notification" } };
  }

  if (parsed.data.validationToken) {
    if (input.queryClientState !== input.clientStateSecret) {
      input.logger.warn("Teams chat notification handshake refused");
      return {
        status: 404,
        body: { error: "unknown_subscription" },
        ignored: "handshake_refused",
      };
    }
    return {
      status: 202,
      body: parsed.data.validationToken,
      contentType: "text/plain",
    };
  }

  const notifications = parsed.data.value ?? [];
  if (notifications.length === 0) {
    return { status: 202, body: "" };
  }

  const createClient = input.createClient ?? createTeamsClientForConnection;
  let stored = 0;
  for (const notification of notifications) {
    if (notification.clientState !== input.clientStateSecret) {
      input.logger.warn(
        "Teams chat notification refused: clientState mismatch",
      );
      continue;
    }

    const chatId = chatIdFromResource(notification.resource);
    const messageId =
      typeof notification.resourceData?.id === "string"
        ? notification.resourceData.id
        : null;
    if (!chatId || !messageId) continue;

    const connections = await resolveTeamsConnections(notification, chatId);
    if (connections.length === 0) {
      input.logger.warn(
        "Teams chat notification refused: unknown subscription",
      );
      continue;
    }

    const counts = await Promise.all(
      connections.map(async (connection) => {
        try {
          return await handleTeamsChatNotificationForConnection({
            connection,
            chatId,
            messageId,
            changeType: notification.changeType,
            createClient,
            logger: input.logger,
          });
        } catch (error) {
          input.logger.warn("Teams chat notification failed for one sign-in", {
            connectionId: connection.id,
            error: error instanceof Error ? error.message : String(error),
          });
          return 0;
        }
      }),
    );
    for (const count of counts) stored += count;
  }

  return { status: 202, body: { ok: true, stored } };
}

/** One connection's share of one notification. Returns 1 when a message was newly stored or removed, else 0. */
async function handleTeamsChatNotificationForConnection(input: {
  connection: TeamsConnection;
  chatId: string;
  messageId: string;
  changeType: string | undefined;
  createClient: TeamsNotificationClientFactory;
  logger: Logger;
}): Promise<number> {
  const { connection, chatId, messageId } = input;

  if (input.changeType === "deleted") {
    const removed = await removeHeldTeamsMessage({
      connectionId: connection.id,
      providerMessageId: messageId,
    });
    return removed ? 1 : 0;
  }

  if (input.changeType !== "updated") {
    const existing = await prisma.chatReadMessage.findUnique({
      where: {
        connectionId_providerMessageId: {
          connectionId: connection.id,
          providerMessageId: messageId,
        },
      },
      select: { id: true },
    });
    if (existing) return 0;
  }

  const client = await input.createClient(connection, input.logger);
  const message = client
    ? await fetchTeamsMessageSafely(client, chatId, messageId, input.logger)
    : null;

  if (!message) {
    await markTeamsConversationPendingFetch({
      connectionId: connection.id,
      providerConversationId: chatId,
    });
    return 0;
  }

  const senderId = message.from?.user?.id ?? null;
  const result = await ingestLiveChatMessage({
    connectionId: connection.id,
    providerConversationId: chatId,
    message: {
      providerMessageId: message.id,
      senderId,
      senderName: message.from?.user?.displayName ?? null,
      sentAt: new Date(message.createdDateTime),
      text: stripTeamsHtml(message.body?.content ?? ""),
      permalink: message.webUrl ?? null,
      threadId: message.replyToId ?? null,
      isRead: Boolean(senderId) && senderId === connection.providerUserId,
    },
    logger: input.logger,
  });
  return result.stored ? 1 : 0;
}

async function fetchTeamsMessageSafely(
  client: TeamsChatReadClient,
  chatId: string,
  messageId: string,
  logger: Logger,
): Promise<GraphChatMessage | null> {
  try {
    return await client.getChatMessage(chatId, messageId);
  } catch (error) {
    logger.warn("Teams chat message fetch failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Flags the conversation for `maintainTeamsChatRead` to re-sync. A chat this
 * connection has never stored a row for yet (seen for the first time through
 * a notification) gets a minimal row instead of being silently skipped, so
 * the failed fetch is still remembered rather than losing the message until
 * an unrelated sync happens to cover this chat. The sync fills in the row's
 * real kind, members, name and webUrl once it runs.
 */
async function markTeamsConversationPendingFetch(input: {
  connectionId: string;
  providerConversationId: string;
}): Promise<void> {
  await prisma.chatReadConversation.upsert({
    where: {
      connectionId_providerConversationId: {
        connectionId: input.connectionId,
        providerConversationId: input.providerConversationId,
      },
    },
    update: { pendingFetch: true },
    create: {
      connectionId: input.connectionId,
      providerConversationId: input.providerConversationId,
      kind: "DM",
      participantIds: [],
      pendingFetch: true,
    },
  });
}

/** Teams connections with at least one conversation a failed fetch left flagged. */
export async function findTeamsConnectionsNeedingPendingFetch(): Promise<
  string[]
> {
  const rows = await prisma.chatReadConversation.findMany({
    where: {
      pendingFetch: true,
      connection: { provider: ChatReadProvider.TEAMS, isConnected: true },
    },
    select: { connectionId: true },
  });
  return [...new Set(rows.map((row) => row.connectionId))];
}

type TeamsConnection = {
  id: string;
  providerUserId: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: Date | null;
  workspaceId: string;
};

const TEAMS_CONNECTION_SELECT = {
  id: true,
  providerUserId: true,
  accessToken: true,
  refreshToken: true,
  expiresAt: true,
  workspaceId: true,
} as const;

/**
 * Every connected Teams connection this notification belongs to. A
 * connection stores only its most recently created subscription id
 * (`createTeamsChatSubscriptions` makes one subscription per chat), so most
 * notifications name a subscription id that is nobody's *current* stored
 * one; the chat id in the resource is what actually finds every colleague
 * who has this chat. The subscription id is still checked directly too, so a
 * connection whose own subscription id happens to match gets found even for
 * a chat it has no stored row for yet.
 */
async function resolveTeamsConnections(
  notification: { subscriptionId: string; resource: string },
  chatId: string | null,
): Promise<TeamsConnection[]> {
  const bySubscription = await prisma.chatReadConnection.findMany({
    where: {
      provider: ChatReadProvider.TEAMS,
      subscriptionId: notification.subscriptionId,
      isConnected: true,
    },
    select: TEAMS_CONNECTION_SELECT,
  });

  const byChat = chatId
    ? (
        await prisma.chatReadConversation.findMany({
          where: {
            providerConversationId: chatId,
            connection: { provider: ChatReadProvider.TEAMS, isConnected: true },
          },
          select: { connection: { select: TEAMS_CONNECTION_SELECT } },
        })
      ).map((row) => row.connection)
    : [];

  const byId = new Map<string, TeamsConnection>();
  for (const connection of [...bySubscription, ...byChat]) {
    byId.set(connection.id, connection);
  }
  return [...byId.values()];
}

/** Graph resources look like `/me/chats('19:abc@thread.v2')/messages`. */
export function chatIdFromResource(resource: string): string | null {
  const match = /\/chats(?:\('([^']+)'\)|\/([^/]+))\/messages/.exec(resource);
  const chatId = match?.[1] ?? match?.[2];
  return chatId ? decodeURIComponent(chatId) : null;
}

/**
 * Subscribes one Teams connection to new-message notifications for its known
 * chats and stores the expiry so the renewal sweep can see it coming. Returns
 * how many subscriptions were created.
 */
export async function createTeamsChatSubscriptions(input: {
  connectionId: string;
  client: TeamsChatReadClient;
  notificationUrl: string;
  clientStateSecret: string;
  logger: Logger;
}): Promise<number> {
  const conversations = await prisma.chatReadConversation.findMany({
    where: { connectionId: input.connectionId },
    select: { providerConversationId: true },
  });

  const expirationDateTime = new Date(
    Date.now() + TEAMS_SUBSCRIPTION_TTL_MINUTES * 60_000,
  ).toISOString();

  let created = 0;
  let latestSubscriptionId: string | null = null;

  for (const conversation of conversations) {
    try {
      const subscription = await input.client.createSubscription({
        chatId: conversation.providerConversationId,
        notificationUrl: input.notificationUrl,
        clientState: input.clientStateSecret,
        expirationDateTime,
      });
      created += 1;
      latestSubscriptionId = subscription.id;
    } catch (error) {
      input.logger.warn("Teams chat subscription failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await prisma.chatReadConnection.update({
    where: { id: input.connectionId },
    data: {
      subscriptionId: latestSubscriptionId,
      subscriptionExpiresAt: created > 0 ? new Date(expirationDateTime) : null,
    },
  });

  return created;
}

/** True when a subscription is inside its renewal window or has lapsed. */
export function subscriptionNeedsRenewal(
  expiresAt: Date | null | undefined,
  renewalWindowMs: number,
  now = Date.now(),
): boolean {
  if (!expiresAt) return true;
  return expiresAt.getTime() - now <= renewalWindowMs;
}

/**
 * The polling fallback. When a subscription has lapsed and cannot be renewed,
 * the connection still gets its messages on this interval instead of going
 * dark — a missed webhook costs latency, never data.
 */
export async function findTeamsConnectionsNeedingPolling(input: {
  renewalWindowMs: number;
  pollIntervalMs: number;
  now?: number;
}): Promise<Array<{ id: string; subscriptionId: string | null }>> {
  const now = input.now ?? Date.now();
  const connections = await prisma.chatReadConnection.findMany({
    where: {
      provider: ChatReadProvider.TEAMS,
      isConnected: true,
    },
    select: {
      id: true,
      subscriptionId: true,
      subscriptionExpiresAt: true,
      lastSyncedAt: true,
    },
  });

  return connections.filter((connection) => {
    const lapsed = subscriptionNeedsRenewal(
      connection.subscriptionExpiresAt,
      input.renewalWindowMs,
      now,
    );
    if (!lapsed) return false;
    const lastSync = connection.lastSyncedAt?.getTime() ?? 0;
    return now - lastSync >= input.pollIntervalMs;
  });
}
