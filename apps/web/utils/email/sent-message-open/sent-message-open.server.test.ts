import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { SafeError } from "@/utils/error";
import type { SendEmailOptions } from "@/utils/email/types";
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
      where: { token, firstOpenedAt: null, autoLoadedAt: null },
      data: { autoLoadedAt: expect.any(Date) },
    });
  });

  it("sorts by method and user agent before reading the row", async () => {
    const token = await newToken();
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );

    await recordSentMessageOpen(token, {
      method: "HEAD",
      userAgent: PERSON.userAgent,
      ...at(),
    });
    await recordSentMessageOpen(token, { ...APPLE, ...at() });

    expect(prisma.sentMessageOpen.findUnique).not.toHaveBeenCalled();
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledTimes(2);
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
    expect(call?.where).toEqual({
      token,
      firstOpenedAt: null,
      autoLoadedAt: null,
    });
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
    return createSentMessageOpenToken("account-1");
  }

  function sentSecondsAgo(seconds: number) {
    prisma.sentMessageOpen.findUnique.mockResolvedValue({
      createdAt: new Date(Date.now() - seconds * 1000),
      sentAt: new Date(Date.now() - seconds * 1000),
    } as never);
  }
});

describe("a load after a slow send", () => {
  const T0 = new Date("2026-12-26T12:00:00.000Z");
  const PERSON = { method: "GET", userAgent: "Mozilla/5.0 (X11) Browser/1.0" };
  let row: { createdAt: Date; sentAt: Date | null };
  let token: string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    row = { createdAt: T0, sentAt: null };
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
    } as never);
    prisma.sentMessageOpen.create.mockImplementation((async (args: {
      data: { token: string };
    }) => {
      token = args.data.token;
      row.createdAt = new Date();
      return { id: "open-1" };
    }) as never);
    prisma.sentMessageOpen.update.mockImplementation((async (args: {
      data: { sentAt?: Date };
    }) => {
      if (args.data.sentAt) row.sentAt = args.data.sentAt;
      return { id: "open-1" };
    }) as never);
    prisma.sentMessageOpen.findUnique.mockImplementation(
      (async () => row) as never,
    );
    prisma.sentMessageOpen.updateMany.mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts a scanner 1 second after a send that took 6 seconds as automatic", async () => {
    await sendTakingSeconds(6, { messageId: "msg-1", threadId: "thread-1" });
    vi.advanceTimersByTime(1000);

    await recordLoad(PERSON);

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledOnce();
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null, autoLoadedAt: null },
      data: { autoLoadedAt: expect.any(Date) },
    });
  });

  it("counts a load after the send answered and the scan window passed as a person's", async () => {
    await sendTakingSeconds(6, { messageId: "msg-1", threadId: "thread-1" });
    vi.advanceTimersByTime(11_000);

    await recordLoad(PERSON);

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null },
      data: expect.objectContaining({ openCount: 1 }),
    });
  });

  it("writes the sent time also when the provider returned no message id", async () => {
    await sendTakingSeconds(6, { messageId: "", threadId: "" });
    vi.advanceTimersByTime(1000);

    await recordLoad(PERSON);

    expect(row.sentAt).toEqual(new Date(T0.getTime() + 6000));
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null, autoLoadedAt: null },
      data: { autoLoadedAt: expect.any(Date) },
    });
  });

  it("counts a load before the provider answered as automatic", async () => {
    const { withSentMessageOpenTracking, recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );
    await withSentMessageOpenTracking({
      emailAccountId: "account-1",
      email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
      logger: createTestLogger(),
    });
    vi.advanceTimersByTime(30_000);

    await recordSentMessageOpen(token, { ...PERSON, loadedAt: new Date() });

    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null, autoLoadedAt: null },
      data: { autoLoadedAt: expect.any(Date) },
    });
  });

  it("counts a load after 2 minutes as a person's when the sent time was never written", async () => {
    prisma.sentMessageOpen.update.mockRejectedValue(new Error("db down"));
    await sendTakingSeconds(1, { messageId: "msg-1", threadId: "thread-1" });
    vi.advanceTimersByTime(120_000);

    await recordLoad(PERSON);

    expect(row.sentAt).toBeNull();
    expect(prisma.sentMessageOpen.updateMany).toHaveBeenCalledWith({
      where: { token, firstOpenedAt: null },
      data: expect.objectContaining({ openCount: 1 }),
    });
  });

  it("does not fail or delay the send when the sent time cannot be written", async () => {
    prisma.sentMessageOpen.update.mockRejectedValue(new Error("db down"));

    await expect(
      sendTakingSeconds(1, { messageId: "msg-1", threadId: "thread-1" }),
    ).resolves.toEqual({ messageId: "msg-1", threadId: "thread-1" });
  });

  it("swallows an error while recording a load", async () => {
    prisma.sentMessageOpen.findUnique.mockRejectedValue(new Error("db down"));
    await sendTakingSeconds(1, { messageId: "msg-1", threadId: "thread-1" });

    await expect(recordLoad(PERSON)).resolves.toBeUndefined();
  });

  async function sendTakingSeconds(
    seconds: number,
    result: { messageId: string; threadId: string },
  ) {
    const { sendHtmlEmailWithOpenTracking } = await import(
      "./sent-message-open.server"
    );
    return sendHtmlEmailWithOpenTracking({
      emailAccountId: "account-1",
      email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
      emailProvider: {
        sendEmailWithHtml: async () => {
          vi.advanceTimersByTime(seconds * 1000);
          return result;
        },
      } as never,
      logger: createTestLogger(),
    });
  }

  async function recordLoad(load: { method: string; userAgent: string }) {
    const { recordSentMessageOpen } = await import(
      "./sent-message-open.server"
    );
    return recordSentMessageOpen(token, { ...load, loadedAt: new Date() });
  }
});

describe("isAuthenticSentMessageOpenToken", () => {
  it("accepts tokens created by createSentMessageOpenToken", async () => {
    const { createSentMessageOpenToken, isAuthenticSentMessageOpenToken } =
      await import("./sent-message-open.server");

    expect(
      isAuthenticSentMessageOpenToken(createSentMessageOpenToken("account-1")),
    ).toBe(true);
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
    expect(sendEmailWithHtml).toHaveBeenCalledWith(
      {
        to: "a@example.com",
        subject: "Hi",
        messageHtml: expect.stringContaining("https://app.example.com/t/"),
      },
      { onAccepted: expect.any(Function) },
    );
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

describe("a send that fails before the provider accepted it", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
    } as never);
    prisma.sentMessageOpen.create.mockResolvedValue({
      id: "open-1",
    } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
    prisma.sentMessageOpen.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("removes the row of a plain send", async () => {
    await expect(
      sendHtmlEmailWithOpenTracking({
        emailAccountId: "account-1",
        email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
        emailProvider: {
          sendEmailWithHtml: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error("refused"), { statusCode: 400 }),
            ),
        } as never,
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("refused");

    const token = prisma.sentMessageOpen.create.mock.calls[0][0].data.token;
    expect(prisma.sentMessageOpen.deleteMany).toHaveBeenCalledWith({
      where: { token },
    });
  });

  it("removes the row of a reply or forward and gives a second finish the first result", async () => {
    const { sendWithOpenTracking } = await import("./tracked-send.server");
    await expect(
      sendWithOpenTracking({
        emailAccountId: "account-1",
        logger: createTestLogger(),
        send: async (finishHtml) => {
          const first = await finishHtml("<p>Hi</p>");
          const second = await finishHtml("<p>Hi</p>");
          expect(second).toBe(first);
          throw new SafeError("refused");
        },
      }),
    ).rejects.toThrow("refused");

    expect(prisma.sentMessageOpen.create).toHaveBeenCalledTimes(1);
    const token = prisma.sentMessageOpen.create.mock.calls[0][0].data.token;
    expect(prisma.sentMessageOpen.deleteMany).toHaveBeenCalledWith({
      where: { token },
    });
  });

  it("keeps the row when the outcome is unknown, such as a dropped connection", async () => {
    await expect(
      sendHtmlEmailWithOpenTracking({
        emailAccountId: "account-1",
        email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
        emailProvider: {
          sendEmailWithHtml: vi
            .fn()
            .mockRejectedValue(new Error("socket hang up")),
        } as never,
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("socket hang up");
    expect(prisma.sentMessageOpen.deleteMany).not.toHaveBeenCalled();
  });
});

describe("send hooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
    } as never);
    prisma.sentMessageOpen.update.mockResolvedValue({
      id: "open-1",
    } as Awaited<ReturnType<typeof prisma.sentMessageOpen.update>>);
  });

  describe("sendWithOpenTracking", () => {
    it("runs beforeSend once, after the tracked html is stored, even when the provider finishes twice", async () => {
      const { sendWithOpenTracking } = await import("./tracked-send.server");
      const order: string[] = [];
      prisma.sentMessageOpen.create.mockImplementation((async () => {
        order.push("store tracked html");
        return { id: "open-1" };
      }) as never);
      const beforeSend = vi.fn(async () => {
        order.push("beforeSend");
      });

      await sendWithOpenTracking({
        emailAccountId: "account-1",
        logger: createTestLogger(),
        beforeSend,
        send: async (finishHtml) => {
          const html = await finishHtml("<p>Hi</p>");
          order.push(`finished ${html.includes("/t/") ? "tracked" : "plain"}`);
          await finishHtml("<p>Hi</p>");
          order.push("provider send");
          return { messageId: "msg-1" };
        },
      });

      expect(beforeSend).toHaveBeenCalledTimes(1);
      expect(order).toEqual([
        "store tracked html",
        "beforeSend",
        "finished tracked",
        "provider send",
      ]);
    });

    it("stops the send when beforeSend throws", async () => {
      const { sendWithOpenTracking } = await import("./tracked-send.server");
      prisma.sentMessageOpen.create.mockResolvedValue({
        id: "open-1",
      } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
      const providerSend = vi.fn();
      const onAccepted = vi.fn();

      await expect(
        sendWithOpenTracking({
          emailAccountId: "account-1",
          logger: createTestLogger(),
          beforeSend: async () => {
            throw new Error("send record unavailable");
          },
          onAccepted,
          send: async (finishHtml) => {
            await finishHtml("<p>Hi</p>");
            providerSend();
            return { messageId: "msg-1" };
          },
        }),
      ).rejects.toThrow("send record unavailable");

      expect(providerSend).not.toHaveBeenCalled();
      expect(onAccepted).not.toHaveBeenCalled();
    });

    it("runs onAccepted with the provider result before resolveMessageId", async () => {
      const { sendWithOpenTracking } = await import("./tracked-send.server");
      prisma.sentMessageOpen.create.mockResolvedValue({
        id: "open-1",
      } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
      const order: string[] = [];
      const onAccepted = vi.fn(async () => {
        order.push("onAccepted");
      });

      const result = await sendWithOpenTracking({
        emailAccountId: "account-1",
        logger: createTestLogger(),
        onAccepted,
        resolveMessageId: async () => {
          order.push("resolveMessageId");
          return "msg-found";
        },
        send: async (finishHtml) => {
          await finishHtml("<p>Hi</p>");
          order.push("provider send");
          return { messageId: null, threadId: "thread-1" };
        },
      });

      expect(order).toEqual([
        "provider send",
        "onAccepted",
        "resolveMessageId",
      ]);
      expect(onAccepted).toHaveBeenCalledWith({
        messageId: null,
        threadId: "thread-1",
      });
      expect(result).toEqual({ messageId: "msg-found", threadId: "thread-1" });
    });

    it("runs onAccepted once, as soon as the provider says it accepted, before the provider's later steps", async () => {
      const { sendWithOpenTracking } = await import("./tracked-send.server");
      prisma.sentMessageOpen.create.mockResolvedValue({
        id: "open-1",
      } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
      const order: string[] = [];
      const onAccepted = vi.fn(async () => {
        order.push("onAccepted");
      });

      const result = await sendWithOpenTracking<{
        messageId: string;
        threadId: string;
      }>({
        emailAccountId: "account-1",
        logger: createTestLogger(),
        onAccepted,
        send: async (finishHtml, accepted) => {
          await finishHtml("<p>Hi</p>");
          order.push("provider accepted");
          await accepted({ messageId: "<made-up@x>", threadId: "thread-1" });
          order.push("copy filed");
          return { messageId: "stored-1", threadId: "thread-1" };
        },
      });

      expect(order).toEqual(["provider accepted", "onAccepted", "copy filed"]);
      expect(onAccepted).toHaveBeenCalledTimes(1);
      expect(onAccepted).toHaveBeenCalledWith({
        messageId: "<made-up@x>",
        threadId: "thread-1",
      });
      expect(result).toEqual({ messageId: "stored-1", threadId: "thread-1" });
    });

    it("still resolves the send when onAccepted rejects", async () => {
      const { sendWithOpenTracking } = await import("./tracked-send.server");
      prisma.sentMessageOpen.create.mockResolvedValue({
        id: "open-1",
      } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);

      await expect(
        sendWithOpenTracking({
          emailAccountId: "account-1",
          logger: createTestLogger(),
          onAccepted: async () => {
            throw new Error("db down");
          },
          send: async (finishHtml) => {
            await finishHtml("<p>Hi</p>");
            return { messageId: "msg-1" };
          },
        }),
      ).resolves.toEqual({ messageId: "msg-1" });
      expect(prisma.sentMessageOpen.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ messageId: "msg-1" }),
        }),
      );
    });
  });

  describe("sendHtmlEmailWithOpenTracking", () => {
    it("runs beforeSend after the tracked html is stored and before the provider send", async () => {
      const order: string[] = [];
      prisma.sentMessageOpen.create.mockImplementation((async () => {
        order.push("store tracked html");
        return { id: "open-1" };
      }) as never);

      await sendHtmlEmailWithOpenTracking({
        emailAccountId: "account-1",
        email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
        emailProvider: {
          sendEmailWithHtml: async () => {
            order.push("provider send");
            return { messageId: "msg-1", threadId: "thread-1" };
          },
        } as never,
        logger: createTestLogger(),
        beforeSend: async () => {
          order.push("beforeSend");
        },
      });

      expect(order).toEqual([
        "store tracked html",
        "beforeSend",
        "provider send",
      ]);
    });

    it("does not send when beforeSend throws", async () => {
      prisma.sentMessageOpen.create.mockResolvedValue({
        id: "open-1",
      } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
      const sendEmailWithHtml = vi.fn();

      await expect(
        sendHtmlEmailWithOpenTracking({
          emailAccountId: "account-1",
          email: {
            to: "a@example.com",
            subject: "Hi",
            messageHtml: "<p>Hi</p>",
          },
          emailProvider: { sendEmailWithHtml } as never,
          logger: createTestLogger(),
          beforeSend: async () => {
            throw new Error("send record unavailable");
          },
        }),
      ).rejects.toThrow("send record unavailable");
      expect(sendEmailWithHtml).not.toHaveBeenCalled();
    });

    it("runs onAccepted once, when the provider says it accepted, before the provider's later steps", async () => {
      prisma.sentMessageOpen.create.mockResolvedValue({
        id: "open-1",
      } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
      const order: string[] = [];
      const onAccepted = vi.fn(async () => {
        order.push("onAccepted");
      });

      await sendHtmlEmailWithOpenTracking({
        emailAccountId: "account-1",
        email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
        emailProvider: {
          sendEmailWithHtml: async (
            _body: unknown,
            options?: SendEmailOptions,
          ) => {
            order.push("provider accepted");
            await options?.onAccepted?.({
              messageId: "<made-up@x>",
              threadId: "thread-1",
            });
            order.push("copy filed");
            return { messageId: "stored-1", threadId: "thread-1" };
          },
        } as never,
        logger: createTestLogger(),
        onAccepted,
      });

      expect(order).toEqual(["provider accepted", "onAccepted", "copy filed"]);
      expect(onAccepted).toHaveBeenCalledTimes(1);
      expect(onAccepted).toHaveBeenCalledWith({
        messageId: "<made-up@x>",
        threadId: "thread-1",
      });
    });

    it("runs onAccepted with the provider result before resolveMessageId, and ignores its failure", async () => {
      prisma.sentMessageOpen.create.mockResolvedValue({
        id: "open-1",
      } as Awaited<ReturnType<typeof prisma.sentMessageOpen.create>>);
      const order: string[] = [];
      const providerResult = { messageId: "", threadId: "thread-1" };

      const result = await sendHtmlEmailWithOpenTracking({
        emailAccountId: "account-1",
        email: { to: "a@example.com", subject: "Hi", messageHtml: "<p>Hi</p>" },
        emailProvider: {
          sendEmailWithHtml: async () => {
            order.push("provider send");
            return providerResult;
          },
        } as never,
        logger: createTestLogger(),
        onAccepted: async (accepted) => {
          order.push(`onAccepted ${accepted.threadId}`);
          throw new Error("db down");
        },
        resolveMessageId: async () => {
          order.push("resolveMessageId");
          return "msg-found";
        },
      });

      expect(order).toEqual([
        "provider send",
        "onAccepted thread-1",
        "resolveMessageId",
      ]);
      expect(result).toEqual({ messageId: "msg-found", threadId: "thread-1" });
    });
  });
});
