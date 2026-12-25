import { describe, expect, it, vi } from "vitest";

const { findFirst, moveDraft } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  moveDraft: vi.fn(),
}));
vi.mock("@/utils/prisma", () => ({
  default: { emailAccount: { findFirst } },
}));
vi.mock("@/utils/email/move-draft", () => ({ moveDraftToMailbox: moveDraft }));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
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
    expect(moveDraft).not.toHaveBeenCalled();
  });
});
