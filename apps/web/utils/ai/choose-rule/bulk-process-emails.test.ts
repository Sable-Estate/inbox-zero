import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { SystemType } from "@/generated/prisma/enums";
import { bulkProcessInboxEmails } from "./bulk-process-emails";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/ai/choose-rule/run-rules", () => ({ runRules: vi.fn() }));

describe("bulkProcessInboxEmails", () => {
  beforeEach(() => {
    prisma.executedRule.findMany.mockResolvedValue([]);
  });

  it.each([
    true,
    undefined,
  ])("hands skipDraftReplies=%s to every rule run", async (skipDraftReplies) => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getInboxMessages: vi
        .fn()
        .mockResolvedValue([
          { id: "m1", threadId: "t1", date: "2026-01-01T00:00:00Z" },
        ]),
    } as never);
    prisma.rule.findMany.mockResolvedValue([
      { id: "r1", actions: [] },
    ] as never);

    await bulkProcessInboxEmails({
      emailAccount: { id: "account-1" } as never,
      provider: "google",
      maxEmails: 20,
      skipArchive: true,
      skipDraftReplies,
      logger: createTestLogger(),
    });

    expect(runRules).toHaveBeenCalledWith(
      expect.objectContaining({ skipArchive: true, skipDraftReplies }),
    );
  });

  it("runs only the rules of the given system types", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getInboxMessages: vi.fn().mockResolvedValue([]),
    } as never);
    prisma.rule.findMany.mockResolvedValue([]);

    await bulkProcessInboxEmails({
      emailAccount: { id: "account-1" } as never,
      provider: "google",
      maxEmails: 20,
      skipArchive: true,
      systemTypes: [SystemType.TO_REPLY],
      logger: createTestLogger(),
    });

    expect(prisma.rule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          systemType: { in: [SystemType.TO_REPLY] },
        }),
      }),
    );
  });

  it("runs every enabled rule when no system types are given", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getInboxMessages: vi.fn().mockResolvedValue([]),
    } as never);
    prisma.rule.findMany.mockResolvedValue([]);

    await bulkProcessInboxEmails({
      emailAccount: { id: "account-1" } as never,
      provider: "google",
      maxEmails: 20,
      skipArchive: true,
      logger: createTestLogger(),
    });

    const where = vi.mocked(prisma.rule.findMany).mock.calls[0][0]?.where;
    expect(where).not.toHaveProperty("systemType");
  });

  it("does not run a mail that already has a result", async () => {
    vi.mocked(runRules).mockReset();
    vi.mocked(createEmailProvider).mockResolvedValue({
      getInboxMessages: vi.fn().mockResolvedValue([
        { id: "m1", threadId: "t1", date: "2026-01-02T00:00:00Z" },
        { id: "m2", threadId: "t2", date: "2026-01-01T00:00:00Z" },
      ]),
    } as never);
    prisma.rule.findMany.mockResolvedValue([
      { id: "r1", actions: [] },
    ] as never);
    prisma.executedRule.findMany.mockResolvedValue([
      { messageId: "m1" },
    ] as never);

    await bulkProcessInboxEmails({
      emailAccount: { id: "account-1" } as never,
      provider: "google",
      maxEmails: 20,
      skipArchive: true,
      skipMailsWithResult: true,
      logger: createTestLogger(),
    });

    expect(runRules).toHaveBeenCalledTimes(1);
    expect(runRules).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ id: "m2" }),
      }),
    );
  });

  it("stops before the next mail once its signal is aborted, and says so", async () => {
    vi.mocked(runRules).mockReset();
    const controller = new AbortController();
    vi.mocked(runRules).mockImplementation(async () => {
      controller.abort();
      return [];
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      getInboxMessages: vi.fn().mockResolvedValue([
        { id: "m1", threadId: "t1", date: "2026-01-02T00:00:00Z" },
        { id: "m2", threadId: "t2", date: "2026-01-01T00:00:00Z" },
      ]),
    } as never);
    prisma.rule.findMany.mockResolvedValue([
      { id: "r1", actions: [] },
    ] as never);

    await expect(
      bulkProcessInboxEmails({
        emailAccount: { id: "account-1" } as never,
        provider: "google",
        maxEmails: 20,
        skipArchive: true,
        signal: controller.signal,
        logger: createTestLogger(),
      } as never),
    ).rejects.toThrow();
    expect(runRules).toHaveBeenCalledTimes(1);
  });

  it("runs every mail when it is not asked to leave out those with a result", async () => {
    vi.mocked(runRules).mockReset();
    vi.mocked(createEmailProvider).mockResolvedValue({
      getInboxMessages: vi
        .fn()
        .mockResolvedValue([
          { id: "m1", threadId: "t1", date: "2026-01-02T00:00:00Z" },
        ]),
    } as never);
    prisma.rule.findMany.mockResolvedValue([
      { id: "r1", actions: [] },
    ] as never);
    prisma.executedRule.findMany.mockResolvedValue([
      { messageId: "m1" },
    ] as never);

    await bulkProcessInboxEmails({
      emailAccount: { id: "account-1" } as never,
      provider: "google",
      maxEmails: 20,
      skipArchive: true,
      logger: createTestLogger(),
    });

    expect(runRules).toHaveBeenCalledTimes(1);
  });

  it("hands its signal to every rule run, so the write can be refused", async () => {
    vi.mocked(runRules).mockReset();
    const controller = new AbortController();
    vi.mocked(createEmailProvider).mockResolvedValue({
      getInboxMessages: vi
        .fn()
        .mockResolvedValue([
          { id: "m1", threadId: "t1", date: "2026-01-02T00:00:00Z" },
        ]),
    } as never);
    prisma.rule.findMany.mockResolvedValue([
      { id: "r1", actions: [] },
    ] as never);

    await bulkProcessInboxEmails({
      emailAccount: { id: "account-1" } as never,
      provider: "google",
      maxEmails: 20,
      skipArchive: true,
      signal: controller.signal,
      logger: createTestLogger(),
    });

    expect(runRules).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
    );
  });
});
