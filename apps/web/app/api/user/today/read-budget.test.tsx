import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");

const { reads, urls } = vi.hoisted(() => ({
  reads: { list: [] as string[] },
  urls: [] as string[],
}));
const setup = vi.hoisted(() => ({ calendars: 1, mailboxes: 8 }));
const allAccounts = Array.from({ length: 8 }, (_, i) => ({
  id: `box-${i + 1}`,
  email: `box${i + 1}@example.com`,
  name: `Box ${i + 1}`,
  image: null,
  provider: "google",
}));

vi.mock("@/utils/email/connected-accounts", () => ({
  getConnectedEmailAccounts: vi.fn(async () =>
    allAccounts.slice(0, setup.mailboxes),
  ),
}));
vi.mock("@/utils/redis/thread-page-buffer", () => ({
  createPageBuffer: vi.fn(() => undefined),
}));
vi.mock("swr", () => ({
  default: (key: string | null) => {
    if (key) urls.push(key);
    return {};
  },
}));
vi.mock("@/hooks/useFeatureFlags", () => ({ useChatReadEnabled: () => false }));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async ({ emailAccountId }) => ({
    name: "google",
    getLabels: async () => {
      reads.list.push(`${emailAccountId}:labels`);
      return [{ id: "L1", name: "To Reply", type: "user" }];
    },
    getThreadsWithQuery: async ({ maxResults }: { maxResults: number }) => {
      reads.list.push(`${emailAccountId}:list`);
      // The provider fetches every listed thread's details: one read each.
      for (let i = 0; i < maxResults; i++)
        reads.list.push(`${emailAccountId}:hydrate`);
      return {
        threads: Array.from({ length: maxResults }, (_, i) => ({
          id: `${emailAccountId}-t${i}`,
          snippet: "s",
          messages: [
            {
              id: `${emailAccountId}-m${i}`,
              threadId: `${emailAccountId}-t${i}`,
              snippet: "s",
              subject: "s",
              date: "2026-12-25T10:00:00Z",
              internalDate: String(Date.UTC(2026, 11, 25, 10) - i * 1000),
              labelIds: ["INBOX", "UNREAD"],
              headers: {
                from: "a@example.com",
                to: "b@example.com",
                subject: "s",
                date: "",
              },
            },
          ],
        })),
        nextPageToken: "more",
      };
    },
    // Worst case: every candidate turns out to be in the bin.
    getThread: async (id: string) => {
      reads.list.push(`${emailAccountId}:thread`);
      return {
        id,
        snippet: "",
        messages: [
          {
            id: "m",
            labelIds: ["TRASH"],
            headers: {
              from: "x@example.com",
              to: "y@example.com",
              subject: "",
              date: "",
            },
          },
        ],
      };
    },
  })),
}));
vi.mock("@/utils/calendar/event-provider", () => ({
  getConnectedCalendarConnections: vi.fn(async () =>
    Array.from({ length: setup.calendars }, (_, i) => ({
      id: `cal-${i}`,
      provider: "google",
    })),
  ),
  createCalendarEventProvidersFromConnections: ({
    connections,
    emailAccountId,
  }: {
    connections: unknown[];
    emailAccountId: string;
  }) =>
    connections.map(() => ({
      fetchEvents: async () => {
        reads.list.push(`${emailAccountId}:calendar`);
        return [];
      },
    })),
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithAuthTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithAuthTestMiddleware();
});

import { GET as getAll } from "@/app/api/threads/all/route";
import { GET as getWaiting } from "./waiting/route";
import { GET as getMeetings } from "./meetings/route";
import {
  useMeetings,
  useNeedsAnswerEmails,
  useNewEmails,
  useWaiting,
} from "@/app/(app)/[emailAccountId]/today/use-today-data";

describe("Today read budget", () => {
  beforeEach(() => {
    setup.calendars = 1;
    setup.mailboxes = 8;
    reads.list = [];
    urls.length = 0;
    prisma.executedRule.findMany.mockResolvedValue([] as never);
    prisma.calendarConnection.count.mockResolvedValue(0 as never);
    prisma.rule.findMany.mockResolvedValue([] as never);
    prisma.threadTracker.findMany.mockImplementation((async (args: {
      where: { emailAccountId: string };
    }) =>
      Array.from({ length: 12 }, (_, i) => ({
        threadId: `${args.where.emailAccountId}-w${i}`,
        messageId: "m",
        sentAt: new Date(Date.UTC(2026, 11, 25, 10) - i * 60_000),
      }))) as never);
  });

  it("one opening with eight mailboxes makes at most 100 provider reads", async () => {
    await openPage();
    expect(reads.list.length).toBeLessThanOrEqual(100);
  });

  it("one mailbox with three calendars makes at most 110 provider reads", async () => {
    setup.mailboxes = 1;
    setup.calendars = 3;
    await openPage();
    expect(
      reads.list.filter((read) => read.endsWith(":calendar")),
    ).toHaveLength(3);
    expect(reads.list.length).toBeLessThanOrEqual(110);
  });
});

async function openPage() {
  const now = new Date(2026, 11, 26, 9, 0);
  function Page() {
    useNeedsAnswerEmails();
    useNewEmails();
    useWaiting();
    useMeetings(now);
    return null;
  }
  renderToString(createElement(Page));
  expect(urls).toHaveLength(4);
  for (const url of urls) {
    const request = new NextRequest(`http://localhost${url}`);
    if (url.startsWith("/api/threads/all")) await getAll(request, {} as never);
    else if (url.includes("waiting")) await getWaiting(request, {} as never);
    else await getMeetings(request, {} as never);
  }
}
