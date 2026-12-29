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
import { maintainSlackChatRead } from "./connect";
import { resetSlackHistoryBudgetMemory } from "./slack-history-budget";

const T0 = Date.now();
const MINUTE = 60_000;

describe("maintainSlackChatRead", () => {
  let db: MemoryChatReadPrisma;
  const clock = createFakeClock(T0);

  beforeEach(() => {
    db = createMemoryChatReadPrisma();
    prismaMock.current = db;
    clock.advance(T0 - clock.now());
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

  function run(
    worlds: Record<string, SlackWorld>,
    options: { deadlineMs?: number } = {},
  ) {
    const slack = createSlackWorldFetch(worlds, clock);
    const promise = maintainSlackChatRead({
      logger: createTestLogger(),
      deadlineAt: clock.now() + (options.deadlineMs ?? 200_000),
      now: clock.now,
      sleep: clock.sleep,
      fetchImpl: slack.fetchImpl,
    });
    return { slack, promise };
  }

  const texts = () => db.__store.chatReadMessage.map((row) => row.text);

  it("finds a message that was missed while the server was off", async () => {
    await connect("tok-a");
    const world: SlackWorld = {
      conversations: [
        {
          id: "D1",
          messages: [
            {
              ts: slackTs(clock.now() - 2 * MINUTE),
              user: "U_D1",
              text: "first",
            },
          ],
        },
      ],
    };
    await run({ "tok-a": world }).promise;
    expect(texts()).toEqual(["first"]);

    world.conversations[0].messages.push({
      ts: slackTs(clock.now() + MINUTE),
      user: "U_D1",
      text: "arrived while we were off",
    });
    clock.advance(16 * MINUTE);
    await run({ "tok-a": world }).promise;
    expect(texts()).toContain("arrived while we were off");
  });

  it("removes a message Slack deleted while the server was off", async () => {
    await connect("tok-a");
    const world: SlackWorld = {
      conversations: [
        {
          id: "D1",
          messages: [
            {
              ts: slackTs(clock.now() - 3 * MINUTE),
              user: "U_D1",
              text: "keep",
            },
            {
              ts: slackTs(clock.now() - 2 * MINUTE),
              user: "U_D1",
              text: "gone",
            },
          ],
        },
      ],
    };
    await run({ "tok-a": world }).promise;
    expect(texts().sort()).toEqual(["gone", "keep"]);

    world.conversations[0].messages.pop();
    clock.advance(16 * MINUTE);
    await run({ "tok-a": world }).promise;
    expect(texts()).toEqual(["keep"]);
  });

  it("removes a conversation the person left, with its messages", async () => {
    await connect("tok-a");
    const message = (text: string) => ({
      ts: slackTs(clock.now() - 2 * MINUTE),
      user: "U_X",
      text,
    });
    const world: SlackWorld = {
      conversations: [
        { id: "C1", messages: [message("stays")] },
        {
          id: "C2",
          messages: [
            { ...message("leaves"), ts: slackTs(clock.now() - MINUTE) },
          ],
        },
      ],
    };
    await run({ "tok-a": world }).promise;
    expect(db.__store.chatReadConversation).toHaveLength(2);

    world.conversations.pop();
    clock.advance(16 * MINUTE);
    await run({ "tok-a": world }).promise;
    expect(
      db.__store.chatReadConversation.map((row) => row.providerConversationId),
    ).toEqual(["C1"]);
    expect(texts()).toEqual(["stays"]);
  });

  it("shows a message as read here after it was read in Slack", async () => {
    await connect("tok-a");
    const sent = clock.now() + MINUTE;
    const world: SlackWorld = {
      conversations: [
        {
          id: "D1",
          lastRead: slackTs(T0),
          messages: [{ ts: slackTs(sent), user: "U_D1", text: "hello" }],
        },
      ],
    };
    clock.advance(2 * MINUTE);
    await run({ "tok-a": world }).promise;
    expect(db.__store.chatReadMessage[0].isRead).toBe(false);
    expect(db.__store.chatReadConversation[0].unreadCount).toBe(1);

    world.conversations[0].lastRead = slackTs(sent + 1000);
    clock.advance(16 * MINUTE);
    await run({ "tok-a": world }).promise;
    expect(db.__store.chatReadMessage[0].isRead).toBe(true);
    expect(db.__store.chatReadConversation[0].unreadCount).toBe(0);
  });

  it("starts a connection at most once in 15 minutes", async () => {
    await connect("tok-a");
    const world: SlackWorld = { conversations: [{ id: "D1", messages: [] }] };
    expect(await run({ "tok-a": world }).promise).toMatchObject({ started: 1 });
    clock.advance(10 * MINUTE);
    const second = run({ "tok-a": world });
    expect(await second.promise).toMatchObject({ started: 0 });
    expect(second.slack.calls).toHaveLength(0);
    clock.advance(6 * MINUTE);
    expect(await run({ "tok-a": world }).promise).toMatchObject({ started: 1 });
  });

  it("does nothing while another run holds the connection", async () => {
    await connect("tok-a");
    db.__store.chatReadConnection[0].leaseOwner = "someone";
    db.__store.chatReadConnection[0].leaseUntil = new Date(
      clock.now() + MINUTE,
    );
    const { slack, promise } = run({
      "tok-a": { conversations: [{ id: "D1", messages: [] }] },
    });
    expect(await promise).toMatchObject({ started: 0 });
    expect(slack.calls).toHaveLength(0);
  });

  it("starts no conversation after 200 seconds and the next run goes on", async () => {
    await connect("tok-a");
    // each conversation's history call is slow in fake time
    const conversations = Array.from({ length: 6 }, (_, i) => ({
      id: `D${i}`,
      messages: [],
    }));
    const world: SlackWorld = { conversations };
    const slack = createSlackWorldFetch({ "tok-a": world }, clock);
    const slowFetch = vi.fn(async (input: string, init?: RequestInit) => {
      const response = await slack.fetchImpl(input, init);
      if (String(input).endsWith("conversations.history"))
        clock.advance(60_000);
      return response;
    }) as unknown as typeof fetch;
    const startedAt = clock.now();
    const result = await maintainSlackChatRead({
      logger: createTestLogger(),
      deadlineAt: startedAt + 200_000,
      now: clock.now,
      sleep: clock.sleep,
      fetchImpl: slowFetch,
    });
    expect(result.stopped).toBe(1);
    const late = slack
      .historyCalls()
      .filter((c) => c.at >= startedAt + 200_000);
    expect(late).toHaveLength(0);
    expect(slack.historyCalls().length).toBeLessThan(6);
  });

  it("a 429 that outlasts the run stops that connection and the others go on", async () => {
    await connect("tok-a", "T1");
    await connect("tok-b", "T2");
    const messages = [
      { ts: slackTs(clock.now() - MINUTE), user: "U_X", text: "b-text" },
    ];
    const { promise } = run({
      "tok-a": {
        conversations: [{ id: "D1", messages: [] }],
        rateLimit: { retryAfterSeconds: 300, until: clock.now() + 3_600_000 },
      },
      "tok-b": { conversations: [{ id: "D2", messages }] },
    });
    const result = await promise;
    expect(result).toMatchObject({ started: 2, stopped: 1, failed: 0 });
    expect(texts()).toEqual(["b-text"]);
  });

  it("logs no message text and no names", async () => {
    await connect("tok-a");
    const logger = createTestLogger();
    const seen: string[] = [];
    for (const level of ["info", "warn", "error", "trace"] as const) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        seen.push(JSON.stringify(args));
      }) as never);
    }
    const slack = createSlackWorldFetch(
      {
        "tok-a": {
          conversations: [
            {
              id: "D1",
              messages: [
                {
                  ts: slackTs(clock.now() - MINUTE),
                  user: "U_D1",
                  text: "secret-body",
                },
              ],
            },
            { id: "D2", messages: [] },
          ],
          rateLimit: { retryAfterSeconds: 5, until: clock.now() + 1000 },
        },
      },
      clock,
    );
    await maintainSlackChatRead({
      logger,
      deadlineAt: clock.now() + 200_000,
      now: clock.now,
      sleep: clock.sleep,
      fetchImpl: slack.fetchImpl,
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join("\n")).not.toContain("secret-body");
    expect(seen.join("\n")).not.toContain("U_D1");
  });
});
