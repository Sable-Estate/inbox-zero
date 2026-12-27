import type { gmail_v1 } from "@googleapis/gmail";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { unarchiveThread as gmailUnarchive } from "@/utils/gmail/label";
import { unarchiveThread as outlookUnarchive } from "@/utils/outlook/label";
import type { OutlookClient } from "@/utils/outlook/client";
import { changeMailForMcp } from "./mail-client";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/provider");
vi.mock("@/utils/mcp/account-selection");
vi.mock("@inboxzero/tinybird", () => ({ publishArchive: vi.fn() }));
vi.mock("@/utils/redis/email-provider-rate-limit", async (importActual) => ({
  ...(await importActual<
    typeof import("@/utils/redis/email-provider-rate-limit")
  >()),
  isEmailProviderRateLimitRedisConfigured: () => false,
  getEmailProviderRateLimitStateFromRedis: async () => null,
}));
const mockGetFolderIds = vi.fn();
vi.mock("@/utils/outlook/message", () => ({
  getFolderIds: (...args: unknown[]) => mockGetFolderIds(...args),
}));

const logger = createTestLogger();

describe("the way back of Archive in the mail client", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    "google",
    "microsoft",
  ])("asks the %s mailbox to put back the one thread and no other", async (kind) => {
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue({
      id: "account",
      email: "owner@example.com",
      name: null,
      provider: kind,
    });
    const provider = {
      archiveThread: vi.fn().mockResolvedValue(undefined),
      unarchiveThread: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
    const args = { emailAccountId: "account", threadId: "thread-a" };
    await changeMailForMcp("user", { ...args, action: "archive" }, logger);
    await changeMailForMcp("user", { ...args, action: "unarchive" }, logger);
    expect(provider.archiveThread).toHaveBeenCalledWith(
      "thread-a",
      "owner@example.com",
    );
    expect(provider.unarchiveThread).toHaveBeenCalledTimes(1);
    expect(provider.unarchiveThread).toHaveBeenCalledWith("thread-a");
  });

  it("puts a Gmail thread back by adding Inbox to that thread only", async () => {
    const modify = vi.fn().mockResolvedValue({ data: {} });
    const gmail = {
      users: { threads: { modify } },
    } as unknown as gmail_v1.Gmail;
    await gmailUnarchive({ gmail, threadId: "thread-a" });
    expect(modify).toHaveBeenCalledTimes(1);
    expect(modify).toHaveBeenCalledWith({
      userId: "me",
      id: "thread-a",
      requestBody: { addLabelIds: ["INBOX"] },
    });
  });

  it("puts a Microsoft conversation back by moving only its messages in the archive folder", async () => {
    mockGetFolderIds.mockResolvedValue({ archive: "archive-id" });
    const filters: string[] = [];
    const moved: string[] = [];
    const api = vi.fn().mockImplementation((path: string) => {
      if (path.includes("/move"))
        return {
          post: async (body: unknown) => {
            moved.push(`${path}:${JSON.stringify(body)}`);
          },
        };
      const builder = {
        filter: (value: string) => {
          filters.push(decodeURIComponent(value));
          return builder;
        },
        select: () => builder,
        top: () => builder,
        get: async () => ({ value: [{ id: "m1" }, { id: "m2" }] }),
      };
      return builder;
    });
    const client = { getClient: () => ({ api }) } as unknown as OutlookClient;
    await outlookUnarchive({ client, threadId: "thread-a", logger });
    expect(filters).toHaveLength(1);
    expect(filters[0]).toContain("conversationId eq 'thread-a'");
    expect(filters[0]).toContain("parentFolderId eq 'archive-id'");
    expect(moved).toEqual([
      '/me/messages/m1/move:{"destinationId":"inbox"}',
      '/me/messages/m2/move:{"destinationId":"inbox"}',
    ]);
  });
});
