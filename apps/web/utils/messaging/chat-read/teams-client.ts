import { z } from "zod";
import { TEAMS_PAGE_SIZE, TEAMS_SUBSCRIPTION_CHANGE_TYPES } from "./constants";
import { ChatReadRateLimited } from "./paging";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

/**
 * The well-known tenant id Microsoft issues to personal (MSA) accounts. The
 * authorize URL already asks for `organizations` only, so reaching this means
 * something unexpected happened; refusing here keeps a personal account from
 * ever producing a connection row.
 */
export const MICROSOFT_PERSONAL_TENANT_ID =
  "9188040d-6c67-4c5b-b112-36a304b66dad";

/**
 * Graph requests this client may make. Chats and messages are GET-only; the
 * mutating verbs are allowed solely on `/subscriptions`, which is the change
 * notification plumbing and never touches message content.
 */
export const GRAPH_CHAT_READ_REQUESTS: ReadonlyArray<{
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: RegExp;
}> = [
  { method: "GET", path: /^\/me$/ },
  { method: "GET", path: /^\/me\/chats(\?.*)?$/ },
  { method: "GET", path: /^\/me\/chats\/[^/]+(\?.*)?$/ },
  { method: "GET", path: /^\/me\/chats\/[^/]+\/messages(\?.*)?$/ },
  { method: "GET", path: /^\/me\/chats\/[^/]+\/messages\/[^/]+(\?.*)?$/ },
  { method: "POST", path: /^\/subscriptions$/ },
  { method: "PATCH", path: /^\/subscriptions\/[^/]+$/ },
  { method: "DELETE", path: /^\/subscriptions\/[^/]+$/ },
];

const graphMeSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  userPrincipalName: z.string().nullish(),
  userType: z.string().nullish(),
  mail: z.string().nullish(),
});

export type GraphMe = z.infer<typeof graphMeSchema>;

const chatMemberSchema = z.object({
  "teams:userId": z.string().optional(),
  "teams:isPrimaryOwner": z.boolean().optional(),
  "teams:isOwner": z.boolean().optional(),
  displayName: z.string().optional(),
  userId: z.string().optional(),
});

const graphChatSchema = z.object({
  id: z.string(),
  chatType: z.string(),
  topic: z.string().nullish(),
  createdDateTime: z.string().nullish(),
  lastUpdatedDateTime: z.string().nullish(),
  // Both ride along on a plain `GET /me/chats` in v1.0 — no `$expand` or
  // `$select` needed (learn.microsoft.com/en-us/graph/api/chat-list).
  webUrl: z.string().nullish(),
  viewpoint: z
    .object({ lastMessageReadDateTime: z.string().nullish() })
    .nullish(),
  members: z.array(chatMemberSchema).optional(),
  lastMessagePreview: z
    .object({
      createdDateTime: z.string().nullish(),
      body: z.object({ content: z.string().nullish() }).optional(),
    })
    .optional(),
});

const graphMessageSchema = z.object({
  id: z.string(),
  createdDateTime: z.string(),
  from: z
    .object({
      user: z
        .object({
          id: z.string().optional(),
          displayName: z.string().nullish(),
          userIdentityType: z.string().optional(),
        })
        .nullish(),
    })
    .nullish(),
  body: z.object({ content: z.string().nullish(), contentType: z.string() }),
  webUrl: z.string().nullish(),
  // Graph names the root of a threaded chat message `messageReference`/
  // `replyToId` depending on version; keep whichever arrives.
  replyToId: z.string().nullish(),
  lastModifiedDateTime: z.string().nullish(),
  deletedDateTime: z.string().nullish(),
  subject: z.string().nullish(),
});

export type GraphChat = z.infer<typeof graphChatSchema>;
export type GraphChatMessage = z.infer<typeof graphMessageSchema>;

export type TeamsChatReadClient = ReturnType<typeof createTeamsChatReadClient>;

export function createTeamsChatReadClient({
  getAccessToken,
  fetchImpl = fetch,
}: {
  /** Resolves a currently-valid delegated token, refreshing if needed. */
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}) {
  const request = <S extends z.ZodTypeAny>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    shape: S,
    body?: unknown,
  ) => callGraph(method, path, shape, body, getAccessToken, fetchImpl);

  return {
    getMe: () => request("GET", "/me", graphMeSchema),

    listChats: async (
      nextLink: string | null,
    ): Promise<{ items: GraphChat[]; nextLink: string | null }> => {
      const path =
        nextLink ??
        `/me/chats?$expand=members,lastMessagePreview&$top=${TEAMS_PAGE_SIZE}`;
      const page = await request("GET", path, graphPageSchema(graphChatSchema));
      return {
        items: page.value,
        nextLink: relativize(page["@odata.nextLink"]),
      };
    },

    /** One chat, for reading a single marked conversation without listing all of them. */
    getChat: (chatId: string): Promise<GraphChat> =>
      request(
        "GET",
        `/me/chats/${encodeURIComponent(chatId)}?$expand=members`,
        graphChatSchema,
      ),

    /**
     * Graph lists chat messages newest change first
     * (`lastModifiedDateTime desc`), and a `$filter` on that property only
     * works together with the same `$orderby`. With `changedSince` the server
     * leaves out everything changed earlier, so paging ends at the window.
     */
    listChatMessages: async (
      chatId: string,
      nextLink: string | null,
      changedSince?: Date,
    ): Promise<{ items: GraphChatMessage[]; nextLink: string | null }> => {
      const window = changedSince
        ? `&$orderby=lastModifiedDateTime%20desc&$filter=lastModifiedDateTime%20gt%20${changedSince.toISOString()}`
        : "";
      const path =
        nextLink ??
        `/me/chats/${encodeURIComponent(chatId)}/messages?$top=${TEAMS_PAGE_SIZE}${window}`;
      const page = await request(
        "GET",
        path,
        graphPageSchema(graphMessageSchema),
      );
      return {
        items: page.value,
        nextLink: relativize(page["@odata.nextLink"]),
      };
    },

    /** One message, fetched at once for a Teams `created`/`updated` notification, which carries only the id. */
    getChatMessage: (
      chatId: string,
      messageId: string,
    ): Promise<GraphChatMessage> =>
      request(
        "GET",
        `/me/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
        graphMessageSchema,
      ),

    /**
     * Subscribes to new-message notifications for one chat. The caller's
     * `clientState` secret is what lets the webhook route prove the
     * notification came from our own subscription.
     */
    createSubscription: ({
      chatId,
      notificationUrl,
      clientState,
      expirationDateTime,
    }: {
      chatId: string;
      notificationUrl: string;
      clientState: string;
      expirationDateTime: string;
    }) =>
      request("POST", "/subscriptions", graphSubscriptionSchema, {
        changeType: TEAMS_SUBSCRIPTION_CHANGE_TYPES,
        notificationUrl,
        resource: `/me/chats/${encodeURIComponent(chatId)}/messages`,
        expirationDateTime,
        clientState,
        includeResourceData: false,
      }),

    renewSubscription: (subscriptionId: string, expirationDateTime: string) =>
      request(
        "PATCH",
        `/subscriptions/${encodeURIComponent(subscriptionId)}`,
        graphSubscriptionSchema,
        { expirationDateTime },
      ),

    deleteSubscription: (subscriptionId: string) =>
      request(
        "DELETE",
        `/subscriptions/${encodeURIComponent(subscriptionId)}`,
        z.unknown(),
      ),
  };
}

const graphSubscriptionSchema = z.object({
  id: z.string(),
  expirationDateTime: z.string(),
  resource: z.string().optional(),
  changeType: z.string().optional(),
});

function graphPageSchema<S extends z.ZodTypeAny>(item: S) {
  return z.object({
    value: z.array(item),
    "@odata.nextLink": z.string().optional(),
  });
}

/** Graph returns absolute URLs; keep the path so the base stays ours. */
function relativize(nextLink: string | undefined): string | null {
  if (!nextLink) return null;
  try {
    const url = new URL(nextLink);
    // Graph's next links carry the API version, which GRAPH_BASE already has.
    return `${url.pathname.replace(/^\/v1\.0/, "")}${url.search}`;
  } catch {
    return nextLink;
  }
}

async function callGraph<S extends z.ZodTypeAny>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  shape: S,
  body: unknown,
  getAccessToken: () => Promise<string>,
  fetchImpl: typeof fetch,
): Promise<z.infer<S>> {
  assertAllowedGraphRequest(method, path);

  const response = await fetchImpl(`${GRAPH_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await getAccessToken()}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (response.status === 429) {
    throw new ChatReadRateLimited(
      retryAfterFrom(response.headers.get("retry-after")),
    );
  }
  if (response.status >= 500) {
    throw Object.assign(new GraphRequestError(method, path, response.status), {
      name: "ChatReadTransient",
    });
  }
  if (!response.ok) {
    throw new GraphRequestError(method, path, response.status);
  }
  if (method === "DELETE" || response.status === 204) {
    return shape.parse(undefined) as z.infer<S>;
  }

  const raw: unknown = await response.json();
  const parsed = shape.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Invalid Graph ${path} response: ${parsed.error.issues
        .map((issue) => issue.message)
        .join(", ")}`,
    );
  }
  return parsed.data;
}

function assertAllowedGraphRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
): void {
  const allowed = GRAPH_CHAT_READ_REQUESTS.some(
    (request) => request.method === method && request.path.test(path),
  );
  if (!allowed) {
    throw new Error(`Teams chat read client cannot ${method} ${path}`);
  }
}

function retryAfterFrom(header: string | null): number {
  const seconds = Number.parseFloat(header ?? "");
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60;
}

/** A Graph answer that was not a success; `status` is the HTTP status as a number. */
export class GraphRequestError extends Error {
  readonly status: number;

  constructor(method: string, path: string, status: number) {
    super(`Graph ${method} ${path} returned ${status}`);
    this.name = "GraphRequestError";
    this.status = status;
  }
}
