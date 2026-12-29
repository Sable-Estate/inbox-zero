import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelScheduledSendForMcp,
  listScheduledSendsForMcp,
} from "@/utils/mcp/scheduled-sends";
import { SafeError } from "@/utils/error";

const listUpcomingScheduledEmails = vi.fn();
const cancelScheduledEmail = vi.fn();

vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "acc-1",
    provider: "google",
    email: "me@example.com",
  })),
}));
vi.mock("@/utils/scheduled-email/service", () => ({
  listUpcomingScheduledEmails: (...args: unknown[]) =>
    listUpcomingScheduledEmails(...args),
  cancelScheduledEmail: (...args: unknown[]) => cancelScheduledEmail(...args),
}));

describe("scheduled sends for MCP", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists the account's rows with an ISO sendAt", async () => {
    listUpcomingScheduledEmails.mockResolvedValue({
      scheduledEmails: [
        {
          id: "s1",
          status: "PENDING",
          sendAt: new Date("2026-12-22T14:00:00.000Z"),
          to: "a@example.com",
          subject: "Hi",
          error: null,
          threadId: "t1",
        },
      ],
    });

    const result = await listScheduledSendsForMcp({ userId: "user_1" });

    expect(listUpcomingScheduledEmails).toHaveBeenCalledWith("acc-1");
    expect(result.scheduledSends).toEqual([
      {
        scheduledEmailId: "s1",
        status: "PENDING",
        sendAt: "2026-12-22T14:00:00.000Z",
        to: "a@example.com",
        subject: "Hi",
        error: null,
      },
    ]);
  });

  it("cancels an id of the resolved account", async () => {
    cancelScheduledEmail.mockResolvedValue(undefined);

    const result = await cancelScheduledSendForMcp({
      userId: "user_1",
      scheduledEmailId: "s1",
    });

    expect(cancelScheduledEmail).toHaveBeenCalledWith("acc-1", "s1");
    expect(result).toMatchObject({ scheduledEmailId: "s1", cancelled: true });
  });

  it("refuses an id of another account", async () => {
    cancelScheduledEmail.mockRejectedValue(new SafeError("not scheduled"));

    await expect(
      cancelScheduledSendForMcp({
        userId: "user_1",
        scheduledEmailId: "other-accounts-id",
      }),
    ).rejects.toThrow("not scheduled");
    expect(cancelScheduledEmail).toHaveBeenCalledWith(
      "acc-1",
      "other-accounts-id",
    );
  });
});
