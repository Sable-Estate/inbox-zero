import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { sendHtmlEmailWithOpenTracking } from "./sent-message-open.server";

const settings = vi.hoisted(() => ({
  OPEN_TRACKING_DEFAULT_ON_USERS: undefined as string | undefined,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    ...original,
    env: new Proxy(original.env, {
      get: (target, key) =>
        key in settings
          ? settings[key as keyof typeof settings]
          : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/utils/prisma");
vi.mock("@/utils/branding", () => ({
  toAbsoluteUrl: (path: string) => `https://app.example.com${path}`,
}));

describe("withSentMessageOpenTracking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = undefined;
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
    } as never);
    prisma.sentMessageOpen.create.mockResolvedValue({
      id: "open-1",
      token: "token",
    } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
  });

  it("injects a pixel and stores a token when tracking is enabled", async () => {
    const { withSentMessageOpenTracking } = await import(
      "./sent-message-open.server"
    );
    const result = await withSentMessageOpenTracking({
      emailAccountId: "account-1",
      threadId: "thread-1",
      email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
      logger: createTestLogger(),
    });

    expect(result.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(result.email.messageHtml).toContain(
      `https://app.example.com/t/${result.token}`,
    );
    expect(prisma.sentMessageOpen.create).toHaveBeenCalledWith({
      data: {
        token: result.token,
        emailAccountId: "account-1",
        threadId: "thread-1",
      },
    });
  });

  it("leaves the email unchanged when tracking is disabled", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: false,
      user: { email: "owner@example.com" },
    } as never);
    const { withSentMessageOpenTracking } = await import(
      "./sent-message-open.server"
    );

    const email = {
      to: "a@example.com",
      subject: "Hi",
      messageHtml: "<p>Hi</p>",
    };
    const result = await withSentMessageOpenTracking({
      emailAccountId: "account-1",
      email,
      logger: createTestLogger(),
    });

    expect(result).toEqual({ email, token: null });
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("a sent email from a mailbox that is off holds no tracking picture", async () => {
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = "owner@example.com";
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: null,
      user: { email: "someone-else@example.com" },
    } as never);
    const { withSentMessageOpenTracking } = await import(
      "./sent-message-open.server"
    );

    const result = await withSentMessageOpenTracking({
      emailAccountId: "account-1",
      email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
      logger: createTestLogger(),
    });

    expect(result.token).toBeNull();
    expect(result.email.messageHtml).toBe("<p>Hi</p>");
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();

    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: null,
      user: { email: "Owner@Example.com" },
    } as never);
    const named = await withSentMessageOpenTracking({
      emailAccountId: "account-2",
      email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
      logger: createTestLogger(),
    });
    expect(named.token).not.toBeNull();
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = undefined;
  });

  it("strips quoted tracking pixels when tracking is disabled", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: false,
      user: { email: "owner@example.com" },
    } as never);
    const { withSentMessageOpenTracking } = await import(
      "./sent-message-open.server"
    );
    const quotedToken = "abcdefghijklmnopqrstuvwxyz012345";

    const result = await withSentMessageOpenTracking({
      emailAccountId: "account-1",
      email: {
        to: "a@example.com",
        subject: "Re: Hi",
        messageHtml: `<p>Thanks</p><blockquote><img src="https://app.example.com/t/${quotedToken}" width="1" height="1" /></blockquote>`,
      },
      logger: createTestLogger(),
    });

    expect(result.token).toBeNull();
    expect(result.email.messageHtml).toBe(
      "<p>Thanks</p><blockquote></blockquote>",
    );
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("sends without tracking when the setting lookup fails", async () => {
    prisma.emailAccount.findUnique.mockRejectedValue(new Error("db down"));
    const { withSentMessageOpenTracking } = await import(
      "./sent-message-open.server"
    );
    const email = {
      to: "a@example.com",
      subject: "Hi",
      messageHtml: "<p>Hi</p>",
    };

    const result = await withSentMessageOpenTracking({
      emailAccountId: "account-1",
      email,
      logger: createTestLogger(),
    });

    expect(result).toEqual({ email, token: null });
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("strips quoted tracking pixels so a reply does not re-embed the original token", async () => {
    const { withSentMessageOpenTracking } = await import(
      "./sent-message-open.server"
    );
    const quotedToken = "abcdefghijklmnopqrstuvwxyz012345";
    const result = await withSentMessageOpenTracking({
      emailAccountId: "account-1",
      email: {
        to: "a@example.com",
        subject: "Re: Hi",
        messageHtml: `<p>Thanks</p><blockquote><img src="https://app.example.com/t/${quotedToken}" width="1" height="1" /></blockquote>`,
      },
      logger: createTestLogger(),
    });

    expect(result.email.messageHtml).not.toContain(quotedToken);
    expect(result.email.messageHtml).toContain(
      `https://app.example.com/t/${result.token}`,
    );
    expect(result.email.messageHtml.match(/\/t\/[A-Za-z0-9_-]{32}/g)).toEqual([
      `/t/${result.token}`,
    ]);
  });
});

describe("recordSentMessageOpen", () => {
  const PERSON = { method: "GET", userAgent: "Mozilla/5.0 (X11) Browser/1.0" };
  const at = () => ({ loadedAt: new Date() });
  const APPLE = { method: "GET", userAgent: "Mozilla/5.0" };
  const GMAIL_PROXY = {
    method: "GET",
    userAgent:
      "Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    prisma.sentMessageOpen.updateMany.mockResolvedValue({ count: 0 });
    sentSecondsAgo(60);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("records a person's first open", async () => {
    prisma.sentMessageOpen.updateMany.mockResolvedValueOnce({ count: 1 });
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen(token, { ...PERSON, ...at() });

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledOnce();
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null },
      data: {
        firstOpenedAt: expect.any(Date),
        lastOpenedAt: expect.any(Date),
        openCount: 1,
      },
    });
  });

  it("increments a person's later opens", async () => {
    prisma.sentMessageOpen.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen(token, { ...PERSON, ...at() });

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenNthCalledWith(2, {
      where: { token, lastOpenedAt: { lt: expect.any(Date) } },
      data: { lastOpenedAt: expect.any(Date), openCount: { increment: 1 } },
    });
  });

  it.each([
    ["a HEAD request", { method: "HEAD", userAgent: PERSON.userAgent }, 60],
    ["Apple's background fetch", APPLE, 60],
    ["a load after 2 seconds", PERSON, 2],
  ])("only marks %s as automatic", async (_name, load, seconds) => {
    sentSecondsAgo(seconds);
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen(token, { ...load, ...at() });

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledOnce();
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null },
      data: { autoLoadedAt: expect.any(Date) },
    });
  });

  it("counts a load after 1 minute as a person's", async () => {
    sentSecondsAgo(60);
    prisma.sentMessageOpen.updateMany.mockResolvedValueOnce({ count: 1 });
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen(token, { ...PERSON, ...at() });

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null },
      data: expect.objectContaining({ openCount: 1 }),
    });
  });

  it("counts Gmail's picture proxy and Outlook after download pictures as a person's", async () => {
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );
    for (const load of [
      GMAIL_PROXY,
      { method: "GET", userAgent: "Microsoft Office/16.0 (Windows NT 10.0)" },
    ]) {
      vi.clearAllMocks();
      sentSecondsAgo(60);
      prisma.sentMessageOpen.updateMany.mockResolvedValueOnce({ count: 1 });
      await recordSentMessageOpen(await newToken(), { ...load, ...at() });
      expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ openCount: 1 }),
        }),
      );
    }
  });

  it("lets a person's load count after an automatic one", async () => {
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );
    await recordSentMessageOpen(token, { ...APPLE, ...at() });
    prisma.sentMessageOpen.updateMany.mockResolvedValueOnce({ count: 1 });

    await recordSentMessageOpen(token, { ...PERSON, ...at() });

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenLastCalledWith({
      where: { token, firstOpenedAt: null },
      data: expect.objectContaining({ firstOpenedAt: expect.any(Date) }),
    });
  });

  it("changes nothing when an automatic load follows a person's", async () => {
    // The guard is in the query: it only matches rows nobody opened yet.
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen(token, { ...APPLE, ...at() });

    const call = prisma.sentMessageOpen.updateMany.mock.calls[0][0];
    expect(call?.where).toEqual({ token, firstOpenedAt: null });
    expect(call?.data).not.toHaveProperty("openCount");
    expect(call?.data).not.toHaveProperty("lastOpenedAt");
  });

  it("never writes the user agent to the database", async () => {
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen(token, { ...GMAIL_PROXY, ...at() });
    await recordSentMessageOpen(token, { ...APPLE, ...at() });

    const written = JSON.stringify(
      prisma.sentMessageOpen.updateMany.mock.calls,
    );
    expect(written).not.toContain("GoogleImageProxy");
    expect(written).not.toContain("Mozilla");
  });

  it("ignores invalid tokens", async () => {
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen("nope", { ...PERSON, ...at() });

    expect(prisma.sentMessageOpen.updateMany).not.toHaveBeenCalled();
  });

  it("ignores format-valid tokens that are not signed", async () => {
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen("abcdefghijklmnopqrstuvwxyz012345", {
      ...PERSON,
      ...at(),
    });

    expect(prisma.sentMessageOpen.updateMany).not.toHaveBeenCalled();
  });

  async function newToken() {
    const { createSentMessageOpenToken } = await import(
      "./sent-message-open.server"
    );
    return createSentMessageOpenToken();
  }

  function sentSecondsAgo(seconds: number) {
    prisma.sentMessageOpen.findUnique.mockResolvedValue({
      createdAt: new Date(Date.now() - seconds * 1000),
    } as never);
  }
});

describe("isAuthenticSentMessageOpenToken", () => {
  it("accepts tokens created by createSentMessageOpenToken", async () => {
    const { createSentMessageOpenToken, isAuthenticSentMessageOpenToken } =
      await import("./sent-message-open.server");

    expect(isAuthenticSentMessageOpenToken(createSentMessageOpenToken())).toBe(
      true,
    );
  });

  it("rejects random format-valid tokens", async () => {
    const { isAuthenticSentMessageOpenToken } = await import(
      "./sent-message-open.server"
    );

    expect(
      isAuthenticSentMessageOpenToken("abcdefghijklmnopqrstuvwxyz012345"),
    ).toBe(false);
  });
});

describe("sendHtmlEmailWithOpenTracking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
    } as never);
    prisma.sentMessageOpen.create.mockResolvedValue({
      id: "open-1",
    } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
    prisma.sentMessageOpen.update.mockResolvedValue({
      id: "open-1",
    } as Awaited<ReturnType<typeof prisma.sentMessageOpen.update>>);
  });

  it("sends the tracked html and associates the provider message", async () => {
    const { sendHtmlEmailWithOpenTracking } = await import(
      "./sent-message-open.server"
    );
    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thread-1",
    });

    const result = await sendHtmlEmailWithOpenTracking({
      emailAccountId: "account-1",
      threadId: "thread-1",
      email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
      emailProvider: { sendEmailWithHtml } as never,
      logger: createTestLogger(),
    });

    expect(result).toEqual({ messageId: "msg-1", threadId: "thread-1" });
    expect(sendEmailWithHtml).toHaveBeenCalledWith({
      to: "a@example.com",
      subject: "Hi",
      messageHtml: expect.stringContaining("https://app.example.com/t/"),
    });
    expect(prisma.sentMessageOpen.update).toHaveBeenCalledWith({
      where: { token: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/) },
      data: { messageId: "msg-1", threadId: "thread-1" },
    });
  });
  it("rejects sendFrom: only a durable send can leave from another mailbox", async () => {
    const sendEmailWithHtml = vi.fn();
    await expect(
      sendHtmlEmailWithOpenTracking({
        emailAccountId: "account-1",
        email: {
          to: "a@example.com",
          subject: "Hi",
          messageHtml: "<p>Hi</p>",
          sendFrom: { emailAccountId: "other" },
        },
        emailProvider: { sendEmailWithHtml } as never,
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Nothing was sent");
    expect(sendEmailWithHtml).not.toHaveBeenCalled();
  });
  it("sends a reply by its stable draft reference even when autosave replaced its message", async () => {
    const updateDraft = vi.fn().mockResolvedValue(undefined);
    const sendDraft = vi
      .fn()
      .mockResolvedValue({ messageId: "sent-1", threadId: "thread-1" });
    const sendEmailWithHtml = vi.fn();
    await sendHtmlEmailWithOpenTracking({
      emailAccountId: "account-1",
      email: {
        to: "recipient@example.com",
        subject: "Example",
        messageHtml: "<p>Example</p>",
        providerDraftId: "draft-1",
        replyToEmail: {
          threadId: "thread-1",
          messageId: "replaced-draft-message",
          headerMessageId: "<old-draft@example.com>",
        },
      },
      emailProvider: { updateDraft, sendDraft, sendEmailWithHtml } as never,
      logger: createTestLogger(),
    });
    expect(updateDraft).toHaveBeenCalledWith(
      "draft-1",
      expect.objectContaining({
        messageHtml: expect.stringContaining("https://app.example.com/t/"),
      }),
    );
    expect(sendDraft).toHaveBeenCalledWith("draft-1");
    expect(sendEmailWithHtml).not.toHaveBeenCalled();
    expect(prisma.sentMessageOpen.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { messageId: "sent-1", threadId: "thread-1" },
      }),
    );
  });
});
