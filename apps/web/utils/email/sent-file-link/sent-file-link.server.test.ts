import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createSentFileLink,
  createSentFileLinkToken,
  readSentFileLinkToken,
  recordSentFileOpening,
  tieSentFileLinks,
} from "./sent-file-link.server";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/branding", () => ({
  toAbsoluteUrl: (path: string) => `https://app.example.com${path}`,
}));

const providerUrl = "https://drive.example.com/s/share1";
const shareId = "share1";
const sentAt = new Date("2026-12-26T12:00:00.000Z");
const browser = "Mozilla/5.0 (X11; Linux x86_64) Browser/1.0";
const secondsAfterSend = (seconds: number) =>
  new Date(sentAt.getTime() + seconds * 1000);

describe("sent file link tokens", () => {
  it("round trips the share id and refuses a changed token", () => {
    const token = createSentFileLinkToken(shareId);
    expect(readSentFileLinkToken(token)).toBe(shareId);
    expect(readSentFileLinkToken(token.replace("share1", "share2"))).toBeNull();
    expect(readSentFileLinkToken(`${token}x`)).toBeNull();
    expect(readSentFileLinkToken(shareId)).toBeNull();
    expect(readSentFileLinkToken(`${shareId}.${"a".repeat(24)}`)).toBeNull();
  });
});

describe("createSentFileLink", () => {
  const input = {
    userId: "user-1",
    emailAccountId: "account-1",
    shareId,
    providerUrl,
    logger: createTestLogger(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findFirst.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
    } as never);
    prisma.sentFileLink.findUnique.mockResolvedValue(null);
    prisma.sentFileLink.create.mockResolvedValue({} as never);
  });

  it("returns our short address and stores the row", async () => {
    const url = await createSentFileLink(input);
    expect(url).toBe(
      `https://app.example.com/f/${createSentFileLinkToken(shareId)}`,
    );
    expect(prisma.sentFileLink.create).toHaveBeenCalledWith({
      data: { shareId, userId: "user-1", emailAccountId: "account-1" },
    });
  });

  it("hands out the provider's link when the switch is off", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      sentMessageOpenTrackingChoice: false,
      user: { email: "owner@example.com" },
    } as never);
    expect(await createSentFileLink(input)).toBe(providerUrl);
    expect(prisma.sentFileLink.create).not.toHaveBeenCalled();
  });

  it("hands out the provider's link when storing fails", async () => {
    prisma.sentFileLink.create.mockRejectedValue(new Error("down"));
    expect(await createSentFileLink(input)).toBe(providerUrl);
  });

  it("hands out the provider's link for a share id that does not fit a path", async () => {
    expect(await createSentFileLink({ ...input, shareId: "a/../b" })).toBe(
      providerUrl,
    );
  });

  it("makes the same address when the link is made twice", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
    } as never);
    const first = await createSentFileLink(input);
    const second = await createSentFileLink(input);
    expect(second).toBe(first);
    expect(prisma.sentFileLink.create).not.toHaveBeenCalled();
  });

  it("does not wrap a share that belongs to another user", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "someone-else",
    } as never);
    expect(await createSentFileLink(input)).toBe(providerUrl);
  });
});

describe("tieSentFileLinks", () => {
  const token = createSentFileLinkToken(shareId);
  const html = `<a href="https://app.example.com/f/${token}">file</a>`;
  const logger = createTestLogger();

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.sentMessageOpen.findUnique.mockResolvedValue({
      id: "open-2",
      threadId: "thread-1",
      emailAccount: { userId: "user-1" },
    } as never);
    prisma.sentFileLink.updateMany.mockResolvedValue({ count: 1 });
  });

  it("ties a link that nothing has taken yet and starts it without an earlier opening", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      sentMessageOpenId: null,
      leftConversationAt: null,
      sentMessageOpen: null,
    } as never);
    await tieSentFileLinks({ html, sentMessageOpenToken: "t", logger });
    expect(prisma.sentFileLink.updateMany).toHaveBeenCalledWith({
      where: { shareId, sentMessageOpenId: null },
      data: {
        sentMessageOpenId: "open-2",
        firstOpenedAt: null,
        lastOpenedAt: null,
        openCount: 0,
        leftConversationAt: null,
      },
    });
  });

  it("does nothing without one of our addresses, not even a lookup", async () => {
    await tieSentFileLinks({
      html: `<a href="https://elsewhere.example.com/f/${token}">x</a>`,
      sentMessageOpenToken: "t",
      logger,
    });
    expect(prisma.sentMessageOpen.findUnique).not.toHaveBeenCalled();
  });

  it("never takes another user's link", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-2",
      sentMessageOpenId: null,
      leftConversationAt: null,
      sentMessageOpen: null,
    } as never);
    await tieSentFileLinks({ html, sentMessageOpenToken: "t", logger });
    expect(prisma.sentFileLink.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the first email when a quote in the same conversation repeats the link", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      sentMessageOpenId: "open-1",
      leftConversationAt: null,
      sentMessageOpen: { threadId: "thread-1" },
    } as never);
    await tieSentFileLinks({ html, sentMessageOpenToken: "t", logger });
    expect(prisma.sentFileLink.updateMany).not.toHaveBeenCalled();
  });

  it("stops counting when the link leaves in another conversation", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      sentMessageOpenId: "open-1",
      leftConversationAt: null,
      sentMessageOpen: { threadId: "thread-other" },
    } as never);
    await tieSentFileLinks({ html, sentMessageOpenToken: "t", logger });
    expect(prisma.sentFileLink.updateMany).toHaveBeenCalledWith({
      where: { shareId, leftConversationAt: null },
      data: { leftConversationAt: expect.any(Date) },
    });
  });

  it("does not end the counting when a conversation is not known", async () => {
    prisma.sentMessageOpen.findUnique.mockResolvedValue({
      id: "open-2",
      threadId: null,
      emailAccount: { userId: "user-1" },
    } as never);
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      sentMessageOpenId: "open-1",
      leftConversationAt: null,
      sentMessageOpen: { threadId: "thread-1" },
    } as never);
    await tieSentFileLinks({ html, sentMessageOpenToken: "t", logger });
    expect(prisma.sentFileLink.updateMany).not.toHaveBeenCalled();
  });

  it("ties a link that was written as plain text", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      sentMessageOpenId: null,
      leftConversationAt: null,
      sentMessageOpen: null,
    } as never);
    await tieSentFileLinks({
      html: `<p>Here: https://app.example.com/f/${token}.</p>`,
      sentMessageOpenToken: "t",
      logger,
    });
    expect(prisma.sentFileLink.updateMany).toHaveBeenCalledWith({
      where: { shareId, sentMessageOpenId: null },
      data: {
        sentMessageOpenId: "open-2",
        firstOpenedAt: null,
        lastOpenedAt: null,
        openCount: 0,
        leftConversationAt: null,
      },
    });
  });

  it("never throws", async () => {
    prisma.sentMessageOpen.findUnique.mockRejectedValue(new Error("down"));
    await expect(
      tieSentFileLinks({ html, sentMessageOpenToken: "t", logger }),
    ).resolves.toBeUndefined();
  });
});

describe("recordSentFileOpening", () => {
  const token = createSentFileLinkToken(shareId);
  const base = { token, userAgent: browser, signedInUserId: null };

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      leftConversationAt: null,
      sentMessageOpen: {
        createdAt: new Date(sentAt.getTime() - 1000),
        sentAt,
        emailAccount: {
          sentMessageOpenTrackingChoice: true,
          user: { email: "owner@example.com" },
        },
      },
    } as never);
    prisma.sentFileLink.updateMany.mockResolvedValue({ count: 1 });
  });

  it("counts a visible opening once, with its time", async () => {
    const loadedAt = secondsAfterSend(60);
    expect(await recordSentFileOpening({ ...base, loadedAt })).toBe(true);
    expect(prisma.sentFileLink.updateMany).toHaveBeenCalledOnce();
    expect(prisma.sentFileLink.updateMany).toHaveBeenCalledWith({
      where: { shareId, firstOpenedAt: null },
      data: { firstOpenedAt: loadedAt, lastOpenedAt: loadedAt, openCount: 1 },
    });
  });

  it("counts later openings", async () => {
    prisma.sentFileLink.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    await recordSentFileOpening({ ...base, loadedAt: secondsAfterSend(120) });
    expect(prisma.sentFileLink.updateMany).toHaveBeenNthCalledWith(2, {
      where: { shareId, lastOpenedAt: { lt: expect.any(Date) } },
      data: { lastOpenedAt: expect.any(Date), openCount: { increment: 1 } },
    });
  });

  it.each([
    ["after 2 seconds", { loadedAt: secondsAfterSend(2) }],
    ["after exactly 10 seconds", { loadedAt: secondsAfterSend(10) }],
    [
      "without a user agent",
      { loadedAt: secondsAfterSend(60), userAgent: null },
    ],
    [
      "by the signed-in sender",
      { loadedAt: secondsAfterSend(60), signedInUserId: "user-1" },
    ],
    [
      "with a changed token",
      { loadedAt: secondsAfterSend(60), token: `${token}x` },
    ],
  ])("does not count an opening %s", async (_name, change) => {
    expect(await recordSentFileOpening({ ...base, ...change })).toBe(false);
    expect(prisma.sentFileLink.updateMany).not.toHaveBeenCalled();
  });

  it("counts a signed-in visitor who is someone else", async () => {
    expect(
      await recordSentFileOpening({
        ...base,
        signedInUserId: "user-2",
        loadedAt: secondsAfterSend(60),
      }),
    ).toBe(true);
  });

  it("does not count before the link is tied to an email", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      leftConversationAt: null,
      sentMessageOpen: null,
    } as never);
    expect(
      await recordSentFileOpening({ ...base, loadedAt: secondsAfterSend(60) }),
    ).toBe(false);
  });

  it("does not count once the link left the conversation", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      leftConversationAt: new Date(),
      sentMessageOpen: { createdAt: sentAt, sentAt, emailAccount: {} },
    } as never);
    expect(
      await recordSentFileOpening({ ...base, loadedAt: secondsAfterSend(60) }),
    ).toBe(false);
  });

  it("does not count when the switch was turned off later", async () => {
    prisma.sentFileLink.findUnique.mockResolvedValue({
      userId: "user-1",
      leftConversationAt: null,
      sentMessageOpen: {
        createdAt: sentAt,
        sentAt,
        emailAccount: {
          sentMessageOpenTrackingChoice: false,
          user: { email: "owner@example.com" },
        },
      },
    } as never);
    expect(
      await recordSentFileOpening({ ...base, loadedAt: secondsAfterSend(60) }),
    ).toBe(false);
    expect(prisma.sentFileLink.updateMany).not.toHaveBeenCalled();
  });

  it("returns false instead of throwing when the database is down", async () => {
    prisma.sentFileLink.findUnique.mockRejectedValue(new Error("down"));
    expect(
      await recordSentFileOpening({ ...base, loadedAt: secondsAfterSend(60) }),
    ).toBe(false);
  });
});
