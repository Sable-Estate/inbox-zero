import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { bulkProcessInboxEmails } from "./bulk-process-emails";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/ai/choose-rule/run-rules", () => ({ runRules: vi.fn() }));

describe("bulkProcessInboxEmails", () => {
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
});
