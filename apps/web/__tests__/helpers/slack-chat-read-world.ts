import { vi } from "vitest";

export type WorldMessage = {
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
};

export type WorldConversation = {
  id: string;
  messages: WorldMessage[];
  lastRead?: string;
  /** Messages of threads, keyed by the root `ts`, root excluded. */
  replies?: Record<string, WorldMessage[]>;
};

export type SlackWorld = {
  conversations: WorldConversation[];
  /** Answers 429 with this many seconds for every history call until `until` (ms). */
  rateLimit?: { retryAfterSeconds: number; until: number };
};

export type SlackCall = {
  token: string;
  method: string;
  channel?: string;
  oldest?: string;
  at: number;
};

/** A fake clock whose `sleep` moves time forward, and a fake Slack keyed by token. */
export function createSlackWorldFetch(
  worlds: Record<string, SlackWorld>,
  clock: { now: () => number },
) {
  const calls: SlackCall[] = [];
  const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
    const method = String(input).split("/api/")[1];
    const headers = init?.headers as Record<string, string>;
    const token = headers.Authorization.replace("Bearer ", "");
    const params = new URLSearchParams(String(init?.body ?? ""));
    const world = worlds[token];
    const channel = params.get("channel") ?? undefined;
    calls.push({
      token,
      method,
      channel,
      oldest: params.get("oldest") ?? undefined,
      at: clock.now(),
    });

    if (
      world.rateLimit &&
      method === "conversations.history" &&
      clock.now() < world.rateLimit.until
    ) {
      return new Response("{}", {
        status: 429,
        headers: { "retry-after": String(world.rateLimit.retryAfterSeconds) },
      });
    }

    const conversation = world.conversations.find((c) => c.id === channel);
    switch (method) {
      case "users.list":
        return ok({ members: [] });
      case "conversations.list":
        return ok({
          channels: world.conversations.map((c) => ({
            id: c.id,
            is_im: true,
            user: `U_${c.id}`,
          })),
        });
      case "conversations.info":
        return ok({ channel: { last_read: conversation?.lastRead } });
      case "conversations.history": {
        const oldest = Number(params.get("oldest") ?? 0);
        return ok({
          messages: (conversation?.messages ?? []).filter(
            (m) => Number(m.ts) >= oldest,
          ),
          has_more: false,
        });
      }
      case "conversations.replies": {
        const root = params.get("ts") ?? "";
        const rootMessage = conversation?.messages.find((m) => m.ts === root);
        return ok({
          messages: [
            ...(rootMessage ? [rootMessage] : []),
            ...(conversation?.replies?.[root] ?? []),
          ],
          has_more: false,
        });
      }
      default:
        return ok({});
    }
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    calls,
    historyCalls: () =>
      calls.filter((c) => c.method === "conversations.history"),
  };
}

export function createFakeClock(start: number) {
  let current = start;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
    advance: (ms: number) => {
      current += ms;
    },
  };
}

export const slackTs = (ms: number) => (ms / 1000).toFixed(6);

function ok(body: unknown) {
  return new Response(JSON.stringify({ ok: true, ...(body as object) }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
