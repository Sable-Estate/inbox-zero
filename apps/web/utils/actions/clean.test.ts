import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMockEmailAccountWithAccount } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { cleanInboxAction, undoCleanInboxAction } from "@/utils/actions/clean";
import { CleanAction } from "@/generated/prisma/enums";
import { bulkPublishToQstash } from "@/utils/upstash";
import { GmailLabel, labelThread } from "@/utils/gmail/label";
import { systemLabelNames } from "@/utils/label";

vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "user@example.com" },
  })),
}));

const { pendingWork, mockGetThreadsWithQuery, mockGmailClient } = vi.hoisted(
  () => ({
    pendingWork: [] as Promise<unknown>[],
    mockGetThreadsWithQuery: vi.fn(),
    mockGmailClient: vi.fn(),
  }),
);

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (callback: () => Promise<unknown>) => {
    pendingWork.push(callback());
  },
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({
    getOrCreateInboxZeroLabel: vi.fn(async (key: string) => ({
      id: `label-${key}`,
    })),
    getThreadsWithQuery: mockGetThreadsWithQuery,
  })),
}));
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: mockGmailClient,
}));
// Keep the real label lookup so both product names are resolved as shipped.
vi.mock("@/utils/gmail/label", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/gmail/label")>()),
  labelThread: vi.fn(async () => {}),
}));
vi.mock("@/utils/assess", () => ({
  getUnhandledCount: vi.fn(async () => ({ type: "inbox" })),
}));
vi.mock("@/utils/user/get", () => ({
  getUserPremium: vi.fn(async () => ({ id: "premium-1" })),
}));
vi.mock("@/utils/premium", () => ({
  isActivePremium: vi.fn(() => true),
}));
vi.mock("@/utils/upstash", () => ({
  bulkPublishToQstash: vi.fn(),
}));

describe("cleanInboxAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pendingWork.length = 0;

    prisma.emailAccount.findUnique.mockResolvedValue(
      getMockEmailAccountWithAccount({
        id: "account-1",
        userId: "user-1",
        provider: "google",
      }) as never,
    );
    prisma.cleanupJob.create.mockResolvedValue({ id: "job-1" } as never);
  });

  it("fetches each page of the inbox once instead of refetching the first page", async () => {
    mockGetThreadsWithQuery
      .mockResolvedValueOnce({
        threads: [{ id: "thread-1" }],
        nextPageToken: "page-2",
      })
      .mockResolvedValueOnce({ threads: [{ id: "thread-2" }] });

    const result = await cleanInboxAction("account-1", {
      action: CleanAction.ARCHIVE,
      daysOld: 0,
      instructions: "",
      skips: {
        reply: true,
        starred: true,
        calendar: true,
        receipt: false,
        attachment: false,
        conversation: false,
      },
    });
    await Promise.all(pendingWork);

    expect(result?.serverError).toBeUndefined();
    expect(mockGetThreadsWithQuery).toHaveBeenCalledTimes(2);
    expect(mockGetThreadsWithQuery.mock.calls[0][0].pageToken).toBeUndefined();
    expect(mockGetThreadsWithQuery.mock.calls[1][0].pageToken).toBe("page-2");

    const publishedThreadIds = vi
      .mocked(bulkPublishToQstash)
      .mock.calls.flatMap(([{ items }]) =>
        items.map((item) => (item.body as { threadId: string }).threadId),
      );
    expect(publishedThreadIds).toEqual(["thread-1", "thread-2"]);
  });

  it("leaves out threads marked processed under either label name", async () => {
    mockGetThreadsWithQuery.mockResolvedValueOnce({ threads: [] });

    await cleanInboxAction("account-1", {
      action: CleanAction.ARCHIVE,
      daysOld: 0,
      instructions: "",
      skips: {
        reply: true,
        starred: true,
        calendar: true,
        receipt: false,
        attachment: false,
        conversation: false,
      },
    });
    await Promise.all(pendingWork);

    expect(mockGetThreadsWithQuery.mock.calls[0][0].query.excludeLabelNames).toEqual(
      systemLabelNames("processed"),
    );
    expect(systemLabelNames("processed")).toContain("Inbox Zero/Processed");
  });
});

describe("undoCleanInboxAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    prisma.emailAccount.findUnique.mockResolvedValue(
      getMockEmailAccountWithAccount({
        id: "account-1",
        userId: "user-1",
        provider: "google",
      }) as never,
    );
    prisma.cleanupThread.findFirst.mockResolvedValue(null as never);
  });

  function mailboxWith(labels: { id: string; name: string }[]) {
    mockGmailClient.mockResolvedValue({
      users: {
        labels: { list: async () => ({ data: { labels } }) },
      },
    });
  }

  it("removes the archived label a mailbox holds under the old name", async () => {
    const legacyName = systemLabelNames("archived")[1];
    mailboxWith([{ id: "label-archived-old", name: legacyName }]);

    const result = await undoCleanInboxAction("account-1", {
      threadId: "thread-1",
      markedDone: true,
      action: CleanAction.ARCHIVE,
    });

    expect(result?.serverError).toBeUndefined();
    expect(labelThread).toHaveBeenCalledWith({
      gmail: expect.anything(),
      threadId: "thread-1",
      addLabelIds: [GmailLabel.INBOX],
      removeLabelIds: ["label-archived-old"],
    });
  });

  it("removes the read label under both names when a mailbox has both", async () => {
    const [currentName, legacyName] = systemLabelNames("marked_read");
    mailboxWith([
      { id: "label-read-new", name: currentName },
      { id: "label-read-old", name: legacyName },
    ]);

    await undoCleanInboxAction("account-1", {
      threadId: "thread-2",
      markedDone: true,
      action: CleanAction.MARK_READ,
    });

    expect(labelThread).toHaveBeenCalledWith({
      gmail: expect.anything(),
      threadId: "thread-2",
      addLabelIds: [GmailLabel.UNREAD],
      removeLabelIds: ["label-read-new", "label-read-old"],
    });
  });
});
