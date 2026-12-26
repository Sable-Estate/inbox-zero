import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");

const {
  getConnectedEmailAccounts,
  getThread,
  getConnections,
  fetchWindow,
  listChatConversations,
  engineCall,
} = vi.hoisted(() => ({
  getConnectedEmailAccounts: vi.fn(),
  getThread: vi.fn(),
  getConnections: vi.fn(),
  fetchWindow: vi.fn(),
  listChatConversations: vi.fn(),
  engineCall: vi.fn(),
}));

vi.mock("@/utils/email/connected-accounts", () => ({
  getConnectedEmailAccounts,
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async ({ emailAccountId }) => ({
    getThread: (id: string) => getThread(emailAccountId, id),
  })),
}));
vi.mock("@/utils/calendar/event-provider", () => ({
  getConnectedCalendarConnections: getConnections,
}));
vi.mock("@/utils/calendar/fetch-events-in-window", () => ({
  fetchCalendarEventsInWindow: fetchWindow,
}));
vi.mock("@/utils/messaging/chat-read/store", () => ({
  listChatConversations,
}));
vi.mock(
  "@/utils/engine/client",
  () => new Proxy({}, { get: () => engineCall }),
);
vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_CHAT_READ_ENABLED: true },
}));
vi.mock("@/utils/middleware", async () => {
  const { addTestAuth } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return {
    withAuth:
      (_scope: string, handler: (request: never) => Promise<Response>) =>
      (request: Request) => {
        const userId = request.headers.get("x-test-user") ?? "user-1";
        return handler(addTestAuth(request, { auth: { userId } }) as never);
      },
  };
});

import { GET as getWaiting } from "./waiting/route";
import { GET as getMeetings } from "./meetings/route";
import { GET as getMessages } from "./messages/route";

const people: Record<
  string,
  { id: string; email: string; provider: string }[]
> = {
  "user-1": [{ id: "box-1", email: "one@example.com", provider: "google" }],
  "user-2": [{ id: "box-2", email: "two@example.com", provider: "google" }],
};

const WINDOW = "start=2026-12-26T05:00:00Z&end=2027-01-02T05:00:00Z";

function request(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost${path}`, { headers });
}

describe("today routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getConnectedEmailAccounts.mockImplementation(
      async ({ userId }: { userId: string }) => people[userId] ?? [],
    );
    prisma.rule.findMany.mockResolvedValue([] as never);
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) => [
      {
        threadId: `thread-of-${args.where.emailAccountId}`,
        messageId: "m",
        sentAt: new Date("2026-12-25T10:00:00Z"),
      },
    ]) as never);
    getThread.mockImplementation(async (box: string, id: string) => ({
      id,
      snippet: "s",
      messages: [
        {
          id: "m",
          subject: `subject of ${box}`,
          snippet: "s",
          date: "2026-12-25T10:00:00Z",
          headers: {
            from: "x@example.com",
            to: "y@example.com",
            subject: "",
            date: "",
          },
        },
      ],
    }));
    getConnections.mockImplementation(async (box: string) => [{ id: box }]);
    fetchWindow.mockImplementation(async ({ emailAccountId }) => ({
      complete: true,
      events: [
        {
          id: emailAccountId,
          title: `meeting of ${emailAccountId}`,
          attendees: [],
          startTime: new Date("2026-12-26T15:00:00Z"),
          endTime: new Date("2026-12-26T16:00:00Z"),
        },
      ],
    }));
    listChatConversations.mockImplementation(async ({ emailAccountId }) => [
      {
        id: `chat-of-${emailAccountId}`,
        kind: "DM",
        unreadCount: 1,
        providerUserId: "me",
        name: "n",
        workspaceName: null,
        lastMessageAt: new Date(),
        lastMessage: {
          senderId: "them",
          senderName: "n",
          text: "t",
          sentAt: new Date(),
        },
      },
    ]);
  });

  it("two people: neither gets a mail, chat or meeting of the other, also with the other's mailbox id in the address or header", async () => {
    for (const [self, other] of [
      ["user-1", "box-2"],
      ["user-2", "box-1"],
    ]) {
      const headers = { "x-test-user": self, "X-Email-Account-ID": other };
      const paths = [
        "/api/user/today/waiting?",
        `/api/user/today/meetings?${WINDOW}&`,
        "/api/user/today/messages?",
      ];
      const routes = [getWaiting, getMeetings, getMessages];
      for (const [index, path] of paths.entries()) {
        // Asking for someone else's mailbox is refused and shows nothing.
        const foreign = await routes[index](
          request(`${path}emailAccountId=${other}`, headers),
          {} as never,
        );
        expect(foreign.status).toBe(404);
        expect(JSON.stringify(await foreign.json())).not.toContain(other);
        // Without a mailbox, or with one's own, only one's own is read.
        const own = self === "user-1" ? "box-1" : "box-2";
        for (const query of ["", `emailAccountId=${own}`]) {
          const mine = await routes[index](
            request(`${path}${query}`, headers),
            {} as never,
          );
          expect(mine.status).toBe(200);
          expect(JSON.stringify(await mine.json())).not.toContain(other);
        }
      }
    }
    for (const call of getConnectedEmailAccounts.mock.calls) {
      expect(call[0]).toMatchObject({ includeInAllAccounts: true });
      expect(Object.keys(call[0]).sort()).toEqual([
        "includeInAllAccounts",
        "userId",
      ]);
    }
  });

  it("mailbox left out of All inboxes: nowhere", async () => {
    getConnectedEmailAccounts.mockImplementation(
      async (input: { includeInAllAccounts?: boolean }) =>
        input.includeInAllAccounts ? [] : people["user-1"],
    );
    const waiting = await (
      await getWaiting(request("/api/user/today/waiting"), {} as never)
    ).json();
    const meetings = await (
      await getMeetings(
        request(`/api/user/today/meetings?${WINDOW}`),
        {} as never,
      )
    ).json();
    const messages = await (
      await getMessages(request("/api/user/today/messages"), {} as never)
    ).json();
    expect(waiting.rows).toEqual([]);
    expect(meetings.events).toEqual([]);
    expect(messages.rows).toEqual([]);
    expect(getThread).not.toHaveBeenCalled();
    expect(fetchWindow).not.toHaveBeenCalled();
    expect(listChatConversations).not.toHaveBeenCalled();
  });

  it("no rule switched on: says so, doesn't say all answered", async () => {
    const none = await (
      await getWaiting(request("/api/user/today/waiting"), {} as never)
    ).json();
    expect(none.rules).toEqual({ toReply: false, awaitingReply: false });
    prisma.rule.findMany.mockResolvedValue([
      { systemType: "TO_REPLY" },
    ] as never);
    const some = await (
      await getWaiting(request("/api/user/today/waiting"), {} as never)
    ).json();
    expect(some.rules).toEqual({ toReply: true, awaitingReply: false });
    const call = prisma.rule.findMany.mock.calls[0][0];
    expect(call?.where).toMatchObject({ enabled: true });
  });

  it("rejects a window of more than 8 days", async () => {
    const response = await getMeetings(
      request(
        "/api/user/today/meetings?start=2026-12-26T00:00:00Z&end=2027-02-01T00:00:00Z",
      ),
      {} as never,
    );
    expect(response.status).toBe(400);
  });

  it("engine off and engine failing: same page, no engine call", async () => {
    const first = await (
      await getWaiting(request("/api/user/today/waiting"), {} as never)
    ).json();
    const second = await (
      await getWaiting(request("/api/user/today/waiting"), {} as never)
    ).json();
    expect(second).toEqual(first);
    expect(engineCall).not.toHaveBeenCalled();

    const roots = [
      join(process.cwd(), "utils/today"),
      join(process.cwd(), "app/api/user/today"),
      join(process.cwd(), "app/(app)/[emailAccountId]/today"),
    ];
    const sources = roots.flatMap((root) => listSources(root));
    expect(sources.length).toBeGreaterThan(5);
    for (const file of sources.filter(
      (f) => !f.endsWith(".test.ts") && !f.endsWith(".test.tsx"),
    )) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(
        /utils\/engine|mail-engine|use-engine-mail-threads|useEngine/,
      );
    }
  });
});

function listSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return listSources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}
