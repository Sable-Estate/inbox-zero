import { describe, expect, it, vi } from "vitest";

const { findFirst, copyDraft, createProvider } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  copyDraft: vi.fn(),
  createProvider: vi.fn(),
}));
vi.mock("@/utils/prisma", () => ({
  default: { emailAccount: { findFirst } },
}));
vi.mock("@/utils/email/move-draft", () => ({ copyDraftToMailbox: copyDraft }));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: createProvider,
}));
vi.mock("@/utils/actions/safe-action", () => {
  const chain: Record<string, unknown> = {};
  chain.metadata = () => chain;
  chain.inputSchema = () => chain;
  chain.action = (fn: unknown) => fn;
  return { actionClient: chain };
});

import { moveComposeDraftAction } from "./move-compose-draft";

describe("moveComposeDraftAction", () => {
  it("refuses a mailbox that belongs to another person", async () => {
    findFirst.mockResolvedValue(null);
    const run = moveComposeDraftAction as unknown as (
      args: unknown,
    ) => Promise<unknown>;
    await expect(
      run({
        ctx: {
          emailAccountId: "a",
          provider: "google",
          userId: "u1",
          logger: {},
        },
        parsedInput: {
          draftId: "d",
          targetEmailAccountId: "someone-elses",
          content: { to: "x@example.com", subject: "s", messageHtml: "" },
        },
      }),
    ).rejects.toThrow("Unauthorized");
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "someone-elses", account: { userId: "u1" } },
      }),
    );
    expect(copyDraft).not.toHaveBeenCalled();
  });

  it("copies the draft, then deletes the first mailbox's draft", async () => {
    findFirst.mockResolvedValue({ account: { provider: "microsoft" } });
    const deleteDraft = vi.fn().mockResolvedValue(true);
    createProvider.mockImplementation(async ({ emailAccountId }) =>
      emailAccountId === "a" ? { deleteDraft } : {},
    );
    copyDraft.mockResolvedValue("copy-1");
    const run = moveComposeDraftAction as unknown as (
      args: unknown,
    ) => Promise<unknown>;
    const result = await run({
      ctx: {
        emailAccountId: "a",
        provider: "google",
        userId: "u1",
        logger: {},
      },
      parsedInput: {
        draftId: "d",
        targetEmailAccountId: "b",
        content: { to: "x@example.com", subject: "s", messageHtml: "" },
      },
    });
    expect(result).toEqual({
      targetDraftId: "copy-1",
      failedAttachments: [],
      sourceDraftDeleted: true,
    });
    expect(deleteDraft).toHaveBeenCalledWith("d");
  });

  it("keeps the first draft when the copy fails", async () => {
    findFirst.mockResolvedValue({ account: { provider: "microsoft" } });
    const deleteDraft = vi.fn();
    createProvider.mockResolvedValue({ deleteDraft });
    copyDraft.mockRejectedValue(new Error("boom"));
    const run = moveComposeDraftAction as unknown as (
      args: unknown,
    ) => Promise<unknown>;
    await expect(
      run({
        ctx: {
          emailAccountId: "a",
          provider: "google",
          userId: "u1",
          logger: {},
        },
        parsedInput: {
          draftId: "d",
          targetEmailAccountId: "b",
          content: { to: "x@example.com", subject: "s", messageHtml: "" },
        },
      }),
    ).rejects.toThrow("boom");
    expect(deleteDraft).not.toHaveBeenCalled();
  });
});
