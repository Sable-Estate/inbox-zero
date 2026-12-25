/**
 * The read-only chat connection's own constants. Nothing here is shared with
 * the notification bot: the bot keeps `SLACK_SCOPES` in
 * `@/utils/messaging/providers/slack/constants` and its `MessagingChannel` row.
 */

export const CHAT_READ_STATE_COOKIE_NAME = {
  SLACK: "chat_read_slack_oauth_state",
  TEAMS: "chat_read_teams_oauth_state",
} as const;

export const CHAT_READ_PKCE_COOKIE_NAME = "chat_read_teams_pkce_verifier";

export const CHAT_READ_OAUTH_STATE_TYPE = {
  SLACK: "chat-read-slack",
  TEAMS: "chat-read-teams",
} as const;

/**
 * Slack user-token scopes for reading the signed-in person's own conversations.
 * A user token is required: the bot token's `im:history` only reaches the bot's
 * own DMs. Every scope is read-only — no `chat:write`, no `reactions:write`,
 * no `im:write`, so the connection cannot post, edit, react to or delete
 * anything.
 */
export const SLACK_CHAT_READ_SCOPES = [
  // Listing conversations
  "channels:read",
  "groups:read",
  "im:read",
  "mpim:read",
  // Reading messages in each kind of conversation
  "channels:history",
  "groups:history",
  "im:history",
  "mpim:history",
  // Turning sender IDs into names, and identifying the workspace
  "users:read",
] as const;

export const SLACK_CHAT_READ_SCOPE_STRING = SLACK_CHAT_READ_SCOPES.join(",");

/** Conversation types the first sync walks. */
export const SLACK_CHAT_READ_CONVERSATION_TYPES = [
  "public_channel",
  "private_channel",
  "im",
  "mpim",
].join(",");

/**
 * Microsoft Graph delegated permissions for reading the signed-in person's own
 * chats. `ChannelMessage.Read.All` is deliberately absent: Teams channel
 * messages need admin consent, which is out of scope for phase 1.
 */
export const TEAMS_CHAT_READ_SCOPES = [
  "Chat.Read",
  "User.Read",
  "offline_access",
] as const;

export const TEAMS_CHAT_READ_SCOPE_STRING = TEAMS_CHAT_READ_SCOPES.join(" ");

/** Work or school accounts only; a personal Microsoft account is refused. */
export const TEAMS_CHAT_READ_TENANT = "organizations";

/** The first sync covers this many days back per conversation. */
export const CHAT_READ_HISTORY_DAYS = 30;

/** The most ids any one delete statement takes, and the size of the pages stored ids are read in. */
export const CHAT_READ_DELETE_BATCH = 1000;

/** Page sizes stay at each provider's documented maximum. */
export const SLACK_PAGE_SIZE = 200;
export const TEAMS_PAGE_SIZE = 50;

/** `listChatMessages` paging: newest page first, capped well under the stored history. */
export const CHAT_READ_MESSAGE_PAGE_DEFAULT = 50;
export const CHAT_READ_MESSAGE_PAGE_MAX = 200;

/** How many times one page may be retried before the conversation is skipped. */
export const CHAT_READ_MAX_ATTEMPTS = 5;

/**
 * Non-Marketplace Slack apps installed in someone else's workspace after
 * 29 May 2025 are limited to 1 request/min for `conversations.history` and
 * `conversations.replies`. Our own workspace keeps the normal limit, so the
 * budget starts optimistic and backs off from whatever the API actually says.
 */
export const SLACK_RATE_LIMIT_FALLBACK_SECONDS = 60;

/**
 * Graph's chat-message change notifications cover all three edits
 * (learn.microsoft.com/en-us/graph/teams-changenotifications-chatmessage:
 * "subscribe to changes (create, update, and delete) to messages in a
 * channel or chat"), so one subscription per chat catches edits and
 * deletions too. The same event delivered through two people's separate
 * subscriptions on the same chat is still one Graph change, not three.
 */
export const TEAMS_SUBSCRIPTION_CHANGE_TYPES = "created,updated,deleted";

/** Graph chat-message subscriptions live about an hour; renew well before. */
export const TEAMS_SUBSCRIPTION_TTL_MINUTES = 55;
export const TEAMS_SUBSCRIPTION_RENEWAL_WINDOW_MINUTES = 10;

/** A lapsed subscription falls back to polling at this interval. */
export const TEAMS_POLL_FALLBACK_MINUTES = 15;

/** A run holds its connection's lease for this long and renews it before each conversation. */
export const CHAT_READ_LEASE_MS = 5 * 60_000;
/** The longest a run goes without renewing its lease, even inside one wait. */
export const CHAT_READ_LEASE_RENEW_MS = 60_000;
export const CHAT_READ_LEASE_POLL_MS = 2000;
export const CHAT_READ_LEASE_WAIT_MS = 5 * 60_000;

/** One scheduled run starts no new conversation after this, and one connection starts at most once per interval. */
export const CHAT_READ_RUN_MAX_MS = 200_000;
export const CHAT_READ_CONNECTION_INTERVAL_MS = 15 * 60_000;

/** Slack allows 50+ `conversations.history` calls a minute (Tier 3); we use 40 over a workspace. */
export const SLACK_HISTORY_CALLS_PER_MINUTE = 40;
/** Scheduled reads leave the rest for the Sync button and the first read after linking. */
export const SLACK_HISTORY_BACKGROUND_CALLS_PER_MINUTE = 30;

/** Conversations with a message this recent are read on every run; the others once a day. */
export const CHAT_READ_ACTIVE_DAYS = 7;
export const CHAT_READ_IDLE_REREAD_MS = 24 * 60 * 60_000;
/** A read starts this far before the end of the last complete read. */
export const CHAT_READ_OVERLAP_MS = 24 * 60 * 60_000;
