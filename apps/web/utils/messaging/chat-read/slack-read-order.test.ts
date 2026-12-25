import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: { eval: vi.fn().mockRejectedValue(new Error("no redis in tests")) },
}));

import { createTestLogger } from "@/__tests__/helpers";
import {
  createMemoryChatReadPrisma,
  type MemoryChatReadPrisma,
} from "@/__tests__/helpers/memory-chat-read-prisma";
import {
  createFakeClock,
  createSlackWorldFetch,
  slackTs,
  type SlackWorld,
} from "@/__tests__/helpers/slack-chat-read-world";
import { maintainSlackChatRead, runChatReadFirstSync } from "./connect";
import { resetSlackHistoryBudgetMemory } from "./slack-history-budget";
import { syncSlackChatRead } from "./sync";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const logger = createTestLogger();

describe("Slack read order and windows", () => {
  let db: MemoryChatReadPrisma;
  const clock = createFakeClock(Date.now());

  beforeEach(() => {
    db = createMemoryChatReadPrisma();
    prismaMock.current = db;
    resetSlackHistoryBudgetMemory();
  });

  async function connect(token: string, workspaceId = "T1") {
    return db.chatReadConnection.create({
      data: {
        provider: "SLACK",
        workspaceId,
        emailAccountId: `account-${token}`,
        scopes: "channels:history",
        accessToken: token,
        providerUserId: "U_OWNER",
        isConnected: true,
      },
    });
  }

  const sync = (
    connection: Awaited<ReturnType<typeof connect>>,
    slack: ReturnType<typeof createSlackWorldFetch>,
    extra: Record<string, unknown> = {},
  ) =>
    syncSlackChatRead(
      {
        id: connection.id,
        accessToken: connection.accessToken,
        workspaceId: connection.workspaceId,
        providerUserId: "U_OWNER",
        createdAt: connection.createdAt,
      },
      {
        logger,
        now: clock.now,
        sleep: clock.sleep,
        fetchImpl: slack.fetchImpl,
        ...extra,
      },
    );

  it("reads never-read, then active, then the others once a day", async () => {
    const connection = await connect("tok");
    const now = clock.now();
    const world: SlackWorld = {
      conversations: [
        "NEW",
        "ACTIVE_OLD",
        "ACTIVE_NEWER",
        "IDLE",
        "IDLE_TODAY",
      ].map((id) => ({ id, messages: [] })),
    };
    const first = createSlackWorldFetch({ tok: world }, clock);
    await sync(connection, first);
    // everything has been read once; now set up the states
    const set = (id: string, data: Record<string, unknown>) => {
      const row = db.__store.chatReadConversation.find(
        (r) => r.providerConversationId === id,
      );
      Object.assign(row as object, data);
    };
    set("NEW", { readUntil: null, syncedAt: new Date(now) });
    set("ACTIVE_OLD", {
      lastMessageAt: new Date(now - DAY),
      syncedAt: new Date(now - 3 * 60 * MINUTE),
    });
    set("ACTIVE_NEWER", {
      lastMessageAt: new Date(now - DAY),
      syncedAt: new Date(now - 60 * MINUTE),
    });
    set("IDLE", {
      lastMessageAt: new Date(now - 20 * DAY),
      syncedAt: new Date(now - 2 * DAY),
    });
    set("IDLE_TODAY", {
      lastMessageAt: new Date(now - 20 * DAY),
      syncedAt: new Date(now - 60 * MINUTE),
    });

    clock.advance(20 * MINUTE);
    const second = createSlackWorldFetch({ tok: world }, clock);
    await sync(connection, second);
    expect(second.historyCalls().map((c) => c.channel)).toEqual([
      "NEW",
      "ACTIVE_OLD",
      "ACTIVE_NEWER",
      "IDLE",
    ]);
  });

  it("starts every read 30 days back", async () => {
    const connection = await connect("tok");
    const startedAt = clock.now();
    const world: SlackWorld = {
      conversations: [
        {
          id: "D1",
          messages: [
            {
              ts: slackTs(startedAt - 60 * MINUTE),
              user: "U_D1",
              text: "recent",
            },
          ],
        },
      ],
    };
    const first = createSlackWorldFetch({ tok: world }, clock);
    await sync(connection, first);
    expect(Number(first.historyCalls()[0].oldest)).toBe(
      Math.floor((startedAt - 30 * DAY) / 1000),
    );
    const row = db.__store.chatReadConversation[0];
    expect(row.readUntil).toEqual(new Date(startedAt));
    expect(row.readFrom).toEqual(new Date(startedAt - 30 * DAY));

    clock.advance(2 * 60 * MINUTE);
    const secondAt = clock.now();
    const second = createSlackWorldFetch({ tok: world }, clock);
    await sync(connection, second);
    expect(Number(second.historyCalls()[0].oldest)).toBe(
      Math.floor((secondAt - 30 * DAY) / 1000),
    );
    expect(db.__store.chatReadConversation[0].readFrom).toEqual(
      new Date(startedAt - 30 * DAY),
    );
  });

  it("reads a thread again only when its latest reply is newer than the read start", async () => {
    const connection = await connect("tok");
    const t = clock.now();
    const root = slackTs(t - 3 * DAY);
    const world: SlackWorld = {
      conversations: [
        {
          id: "D1",
          messages: [
            {
              ts: root,
              thread_ts: root,
              user: "U_D1",
              text: "root",
              reply_count: 1,
              latest_reply: slackTs(t - 2 * DAY),
            },
            { ts: slackTs(t - 60 * MINUTE), user: "U_D1", text: "recent" },
          ],
          replies: {
            [root]: [
              {
                ts: slackTs(t - 2 * DAY),
                thread_ts: root,
                user: "U_D1",
                text: "reply one",
              },
            ],
          },
        },
      ],
    };
    await sync(connection, createSlackWorldFetch({ tok: world }, clock));

    // The second read starts 24 hours before the first; this thread's last
    // reply is older, so the thread is not read again.
    clock.advance(60 * MINUTE);
    const quiet = createSlackWorldFetch({ tok: world }, clock);
    await sync(connection, quiet);
    expect(
      quiet.calls.filter((c) => c.method === "conversations.replies"),
    ).toHaveLength(0);

    // A new reply arrives in the old thread; its root is older than the last
    // read, and the thread is still read again.
    const fresh = root;
    const replyAt = clock.now() - 5 * MINUTE;
    world.conversations[0].messages[0] = {
      ...world.conversations[0].messages[0],
      reply_count: 2,
      latest_reply: slackTs(replyAt),
    };
    world.conversations[0].replies = {
      [fresh]: [
        ...(world.conversations[0].replies?.[fresh] ?? []),
        {
          ts: slackTs(replyAt),
          thread_ts: fresh,
          user: "U_D1",
          text: "reply two",
        },
      ],
    };
    clock.advance(10 * MINUTE);
    const busy = createSlackWorldFetch({ tok: world }, clock);
    await sync(connection, busy);
    const replyCalls = busy.calls.filter(
      (c) => c.method === "conversations.replies",
    );
    expect(replyCalls).toHaveLength(1);
    expect(db.__store.chatReadMessage.map((m) => m.text)).toContain(
      "reply two",
    );
  });

  it("keeps what is stored and starts from the same place after a failed second page", async () => {
    const connection = await connect("tok");
    const t = clock.now();
    const world: SlackWorld = {
      conversations: [
        {
          id: "D1",
          messages: [
            { ts: slackTs(t - 3 * MINUTE), user: "U_D1", text: "stored" },
          ],
        },
      ],
    };
    await sync(connection, createSlackWorldFetch({ tok: world }, clock));
    const readUntil = db.__store.chatReadConversation[0].readUntil;
    expect(db.__store.chatReadMessage).toHaveLength(1);

    clock.advance(2 * 60 * MINUTE);
    // second run: first page says more, second page fails
    const calls: string[] = [];
    const failing = vi.fn(async (input: string, init?: RequestInit) => {
      const method = String(input).split("/api/")[1];
      const params = new URLSearchParams(String(init?.body ?? ""));
      if (method === "conversations.history") {
        calls.push(params.get("oldest") ?? "");
        if (!params.get("cursor")) {
          return Response.json({
            ok: true,
            messages: [
              {
                ts: slackTs(clock.now() - MINUTE),
                user: "U_D1",
                text: "page one",
              },
            ],
            has_more: true,
            response_metadata: { next_cursor: "c2" },
          });
        }
        return new Response("{}", { status: 400 });
      }
      return createSlackWorldFetch({ tok: world }, clock).fetchImpl(
        input,
        init,
      );
    }) as unknown as typeof fetch;
    const result = await sync(connection, { fetchImpl: failing } as never);
    expect(result.failedConversations).toHaveLength(1);
    expect(db.__store.chatReadMessage.map((m) => m.text)).toEqual(["stored"]);
    expect(db.__store.chatReadConversation[0].readUntil).toEqual(readUntil);

    clock.advance(20 * MINUTE);
    const retryAt = clock.now();
    const retry = createSlackWorldFetch({ tok: world }, clock);
    await sync(connection, retry);
    expect(Number(calls[0])).toBeLessThan(
      Number(retry.historyCalls()[0].oldest),
    );
    expect(Number(retry.historyCalls()[0].oldest)).toBe(
      Math.floor((retryAt - 30 * DAY) / 1000),
    );
  });

  it("10 people with 100 conversations each: 40 calls a minute at most, 200 seconds at most, all read within 55 minutes", async () => {
    const people = 10;
    const perPerson = 100;
    const worlds: Record<string, SlackWorld> = {};
    const start = clock.now();
    for (let p = 0; p < people; p++) {
      await connect(`tok-${p}`);
      worlds[`tok-${p}`] = {
        conversations: Array.from({ length: perPerson }, (_, i) => ({
          id: `C${p}_${i}`,
          messages: [
            { ts: slackTs(start - DAY), user: "U_X", text: `m${p}-${i}` },
          ],
        })),
      };
    }
    const slack = createSlackWorldFetch(worlds, clock);
    const runStarts: number[] = [];
    const deadlines: number[] = [];

    for (let tick = 0; tick < 11; tick++) {
      const tickStart = start + tick * 5 * MINUTE;
      if (clock.now() < tickStart) clock.advance(tickStart - clock.now());
      runStarts.push(clock.now());
      const deadlineAt = clock.now() + 200_000;
      deadlines.push(deadlineAt);
      // The Sync button of the last person is pressed during the third run.
      const button =
        tick === 2
          ? runChatReadFirstSync({
              connectionId: db.__store.chatReadConnection[9].id,
              provider: "SLACK",
              logger,
              clock: {
                now: clock.now,
                sleep: clock.sleep,
                fetchImpl: slack.fetchImpl,
              },
            })
          : Promise.resolve(null);
      await Promise.all([
        maintainSlackChatRead({
          logger,
          deadlineAt,
          now: clock.now,
          sleep: clock.sleep,
          fetchImpl: slack.fetchImpl,
        }),
        button,
      ]);
    }

    const times = slack
      .historyCalls()
      .map((c) => c.at)
      .sort((a, b) => a - b);
    expect(times.length).toBeGreaterThan(900);
    for (const end of times) {
      const inMinute = times.filter((at) => at > end - MINUTE && at <= end);
      expect(inMinute.length).toBeLessThanOrEqual(40);
    }
    // Scheduled reads of a run never start after its 200 seconds.
    const scheduledAfterDeadline = slack
      .historyCalls()
      .filter((c) =>
        deadlines.some(
          (d, i) => c.at >= d && c.at < runStarts[i] + 5 * MINUTE && i !== 2,
        ),
      );
    expect(scheduledAfterDeadline).toHaveLength(0);

    const unread = db.__store.chatReadConversation.filter((c) => !c.readUntil);
    expect(unread).toHaveLength(0);
    expect(db.__store.chatReadConversation).toHaveLength(people * perPerson);
    // Simulates an hour of runs; the default limit is too short on a busy machine.
  }, 30_000);
});
