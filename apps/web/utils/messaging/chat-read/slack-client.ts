import { z } from "zod";
import {
  SLACK_CHAT_READ_CONVERSATION_TYPES,
  SLACK_PAGE_SIZE,
} from "./constants";
import { ChatReadRateLimited, type ChatReadPage } from "./paging";

const SLACK_API_BASE = "https://slack.com/api";

/**
 * Every Slack method this client may call. Read-only by construction: no
 * `chat.postMessage`, `chat.update`, `chat.delete`, `reactions.add`,
 * `conversations.join` or any other mutating method appears here, and
 * `callSlack` refuses anything outside the list.
 */
export const SLACK_CHAT_READ_METHODS = [
  "auth.test",
  "conversations.list",
  "conversations.info",
  "conversations.history",
  "conversations.replies",
  "chat.getPermalink",
  "users.list",
  "users.info",
] as const;

export type SlackChatReadMethod = (typeof SLACK_CHAT_READ_METHODS)[number];

const conversationSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  is_im: z.boolean().optional(),
  is_mpim: z.boolean().optional(),
  is_private: z.boolean().optional(),
  is_channel: z.boolean().optional(),
  is_group: z.boolean().optional(),
  is_member: z.boolean().optional(),
  user: z.string().optional(),
  members: z.array(z.string()).optional(),
});

const messageSchema = z.object({
  ts: z.string(),
  thread_ts: z.string().optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  text: z.string().optional(),
  type: z.string().optional(),
  subtype: z.string().optional(),
  reply_count: z.number().optional(),
  latest_reply: z.string().optional(),
});

export type SlackConversation = z.infer<typeof conversationSchema>;
export type SlackMessage = z.infer<typeof messageSchema>;

export type SlackChatReadClient = ReturnType<typeof createSlackChatReadClient>;

/**
 * A Slack Web API client bound to one person's **user** token. It can only
 * read: the method allow-list above is the whole surface, so the read-only
 * guarantee is structural rather than a promise.
 */
export function createSlackChatReadClient({
  userToken,
  fetchImpl = fetch,
}: {
  userToken: string;
  fetchImpl?: typeof fetch;
}) {
  const call = <S extends z.ZodTypeAny>(
    method: SlackChatReadMethod,
    params: Record<string, string | number | undefined>,
    shape: S,
  ) => callSlack(method, params, shape, userToken, fetchImpl);

  const authTestResponse = z.object({
    user_id: z.string(),
    team_id: z.string(),
    team: z.string(),
    url: z.string().optional(),
  });

  return {
    /** Identifies the workspace and the authorizing user. */
    authTest: () => call("auth.test", {}, authTestResponse),

    /** Whether the token's owner is in the conversation. */
    isMemberOf: async (channelId: string): Promise<"member" | "not_member"> => {
      try {
        const info = await call(
          "conversations.info",
          { channel: channelId },
          z.object({
            channel: z.object({ is_member: z.boolean().optional() }),
          }),
        );
        return info.channel.is_member === false ? "not_member" : "member";
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.endsWith("error: channel_not_found")
        ) {
          return "not_member";
        }
        throw error;
      }
    },

    /**
     * The person's own read marker for the conversation, `null` when Slack
     * does not report one (channels the docs don't show `last_read` on) or on
     * an error other than rate limiting — treated the same as "no
     * information" by the sync, never as a reason to fail it. A 429 is
     * rethrown so the caller's backoff can wait and retry rather than
     * mistaking "Slack is busy right now" for "no marker", which would make
     * already-read messages look unread.
     */
    getLastRead: (channelId: string): Promise<string | null> =>
      call(
        "conversations.info",
        { channel: channelId },
        z.object({ channel: z.object({ last_read: z.string().optional() }) }),
      )
        .then((info) => info.channel.last_read ?? null)
        .catch((error) => {
          if (error instanceof ChatReadRateLimited) throw error;
          return null;
        }),

    /** The display name for one sender id. `null` when Slack has none or on error. */
    getUserName: (userId: string): Promise<string | null> =>
      call(
        "users.info",
        { user: userId },
        z.object({
          user: z.object({
            name: z.string().optional(),
            real_name: z.string().optional(),
            profile: z
              .object({ display_name: z.string().optional() })
              .optional(),
          }),
        }),
      )
        .then(
          (info) =>
            info.user.profile?.display_name ||
            info.user.real_name ||
            info.user.name ||
            null,
        )
        .catch(() => null),

    listConversations: (
      cursor: string | null,
    ): Promise<ChatReadPage<SlackConversation>> =>
      call(
        "conversations.list",
        {
          types: SLACK_CHAT_READ_CONVERSATION_TYPES,
          limit: SLACK_PAGE_SIZE,
          exclude_archived: "true",
          cursor: cursor ?? undefined,
        },
        z.object({
          channels: z.array(conversationSchema),
          response_metadata: z
            .object({ next_cursor: z.string().optional() })
            .optional(),
        }),
      ).then((page) => ({
        items: page.channels,
        nextCursor: page.response_metadata?.next_cursor || null,
      })),

    readHistory: ({
      channel,
      oldest,
      cursor,
    }: {
      channel: string;
      oldest: number;
      cursor: string | null;
    }): Promise<ChatReadPage<SlackMessage>> =>
      call(
        "conversations.history",
        {
          channel,
          oldest,
          limit: SLACK_PAGE_SIZE,
          cursor: cursor ?? undefined,
        },
        messagesPageSchema,
      ).then(toPage),

    readReplies: ({
      channel,
      ts,
      cursor,
    }: {
      channel: string;
      ts: string;
      cursor: string | null;
    }): Promise<ChatReadPage<SlackMessage>> =>
      call(
        "conversations.replies",
        { channel, ts, limit: SLACK_PAGE_SIZE, cursor: cursor ?? undefined },
        messagesPageSchema,
      ).then(toPage),

    /** The "Open in Slack" link. Read-only; returns null when Slack refuses. */
    getPermalink: async ({
      channel,
      messageTs,
    }: {
      channel: string;
      messageTs: string;
    }): Promise<string | null> => {
      try {
        const result = await call(
          "chat.getPermalink",
          { channel, message_ts: messageTs },
          z.object({ permalink: z.string() }),
        );
        return result.permalink;
      } catch {
        return null;
      }
    },

    listUsers: (
      cursor: string | null,
    ): Promise<
      ChatReadPage<{
        id: string;
        real_name?: string;
        name?: string;
        profile?: { display_name?: string };
      }>
    > =>
      call(
        "users.list",
        { limit: SLACK_PAGE_SIZE, cursor: cursor ?? undefined },
        z.object({
          members: z.array(
            z.object({
              id: z.string(),
              real_name: z.string().optional(),
              name: z.string().optional(),
              profile: z
                .object({ display_name: z.string().optional() })
                .optional(),
            }),
          ),
          response_metadata: z
            .object({ next_cursor: z.string().optional() })
            .optional(),
        }),
      ).then((page) => ({
        items: page.members,
        nextCursor: page.response_metadata?.next_cursor || null,
      })),
  };
}

const messagesPageSchema = z.object({
  messages: z.array(messageSchema),
  has_more: z.boolean().optional(),
  response_metadata: z
    .object({ next_cursor: z.string().optional() })
    .optional(),
});

function toPage(
  page: z.infer<typeof messagesPageSchema>,
): ChatReadPage<SlackMessage> {
  return {
    items: page.messages,
    nextCursor:
      page.has_more === false
        ? null
        : page.response_metadata?.next_cursor || null,
  };
}

async function callSlack<S extends z.ZodTypeAny>(
  method: SlackChatReadMethod,
  params: Record<string, string | number | undefined>,
  shape: S,
  userToken: string,
  fetchImpl: typeof fetch,
): Promise<z.infer<S>> {
  // The allow-list is checked at runtime too, so a future edit that adds a
  // mutating method fails here rather than silently posting to a workspace.
  if (!SLACK_CHAT_READ_METHODS.includes(method)) {
    throw new Error(`Slack chat read client cannot call ${method}`);
  }

  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) body.set(key, String(value));
  }

  const response = await fetchImpl(`${SLACK_API_BASE}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${userToken}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });

  if (response.status === 429) {
    throw new ChatReadRateLimited(
      retryAfterFrom(response.headers.get("retry-after")),
    );
  }
  if (response.status >= 500) {
    throw Object.assign(
      new Error(`Slack ${method} returned ${response.status}`),
      {
        name: "ChatReadTransient",
      },
    );
  }

  const raw = (await response.json()) as Record<string, unknown>;

  if (raw.ok !== true) {
    const slackError = String(raw.error ?? "unknown_error");
    if (slackError === "rate_limited") {
      throw new ChatReadRateLimited(
        retryAfterFrom(response.headers.get("retry-after")),
      );
    }
    throw new Error(`Slack ${method} error: ${slackError}`);
  }

  const parsed = shape.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Invalid Slack ${method} response: ${parsed.error.issues
        .map((issue) => issue.message)
        .join(", ")}`,
    );
  }
  return parsed.data;
}

function retryAfterFrom(header: string | null): number {
  const seconds = Number.parseFloat(header ?? "");
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60;
}
