import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { issueSentMessageOpenAddress } from "./sent-message-open-address.server";
import { isSentMessageOpenTokenOfMailbox } from "./sent-message-open.server";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/branding", () => ({
  toAbsoluteUrl: (path: string) => `https://app.example.com${path}`,
}));

describe("issueSentMessageOpenAddress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
      account: { disconnectedAt: null },
    } as never);
  });

  it("answers with a picture address of this mailbox and saves nothing", async () => {
    const address = await issueSentMessageOpenAddress("mailbox-a");
    const token = address?.replace("https://app.example.com/t/", "") ?? "";
    expect(isSentMessageOpenTokenOfMailbox(token, "mailbox-a")).toBe(true);
    expect(isSentMessageOpenTokenOfMailbox(token, "mailbox-b")).toBe(false);
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("answers nothing when read status is off", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: false,
      user: { email: "owner@example.com" },
      account: { disconnectedAt: null },
    } as never);
    expect(await issueSentMessageOpenAddress("mailbox-a")).toBeNull();
  });

  it("answers nothing for an unknown or disconnected mailbox", async () => {
    prisma.emailAccount.findUnique.mockResolvedValueOnce(null);
    expect(await issueSentMessageOpenAddress("missing")).toBeNull();
    prisma.emailAccount.findUnique.mockResolvedValueOnce({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
      account: { disconnectedAt: new Date() },
    } as never);
    expect(await issueSentMessageOpenAddress("mailbox-a")).toBeNull();
  });
});
