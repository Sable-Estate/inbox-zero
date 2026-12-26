import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createSentMessageOpenToken,
  isAuthenticSentMessageOpenToken,
  isSentMessageOpenTokenOfMailbox,
} from "./sent-message-open.server";
import { matchSentMessageOpen } from "./sent-message-open-match.server";

const settings = vi.hoisted(() => ({
  NEXT_PUBLIC_BASE_URL: "https://app.example.com",
  EMAIL_ENCRYPT_SALT: "test-salt-for-sent-message-open",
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

const SENT_AT = "2026-12-20T10:00:00.000Z";

describe("mailbox-bound sent-message open tokens", () => {
  it("is 32 characters and passes the existing authenticity check", () => {
    const token = createSentMessageOpenToken("mailbox-a");
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(isAuthenticSentMessageOpenToken(token)).toBe(true);
  });

  it("proves its own mailbox and refuses another", () => {
    const token = createSentMessageOpenToken("mailbox-a");
    expect(isSentMessageOpenTokenOfMailbox(token, "mailbox-a")).toBe(true);
    expect(isSentMessageOpenTokenOfMailbox(token, "mailbox-b")).toBe(false);
  });

  it("refuses a tampered token", () => {
    const token = createSentMessageOpenToken("mailbox-a");
    const flipped = `${token.slice(0, 5)}${token[5] === "A" ? "B" : "A"}${token.slice(6)}`;
    expect(isSentMessageOpenTokenOfMailbox(flipped, "mailbox-a")).toBe(false);
  });

  it("refuses a token that only the outer check accepts", () => {
    // Same shape as before: random bytes with no mailbox tag.
    const legacy = createSentMessageOpenToken("mailbox-a").replace(
      /^.{4}/,
      "AAAA",
    );
    expect(isSentMessageOpenTokenOfMailbox(legacy, "mailbox-a")).toBe(false);
  });
});

describe("matchSentMessageOpen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: true,
      user: { email: "owner@example.com" },
    } as never);
    prisma.sentMessageOpen.findMany.mockResolvedValue([] as never);
    prisma.sentMessageOpen.create.mockResolvedValue({} as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates a row for one own token that has none yet", async () => {
    const token = createSentMessageOpenToken("mailbox-a");
    await run("mailbox-a", pixel(token));

    expect(prisma.sentMessageOpen.create).toHaveBeenCalledTimes(1);
    expect(prisma.sentMessageOpen.create).toHaveBeenCalledWith({
      data: {
        token,
        emailAccountId: "mailbox-a",
        messageId: "message-1",
        threadId: "thread-1",
        createdAt: new Date(SENT_AT),
      },
    });
  });

  it("takes only the new token when an older one is quoted", async () => {
    const quoted = createSentMessageOpenToken("mailbox-a");
    const fresh = createSentMessageOpenToken("mailbox-a");
    prisma.sentMessageOpen.findMany.mockResolvedValue([
      { token: quoted },
    ] as never);

    await run("mailbox-a", pixel(fresh) + pixel(quoted));

    expect(prisma.sentMessageOpen.create).toHaveBeenCalledTimes(1);
    expect(prisma.sentMessageOpen.create.mock.calls[0][0].data.token).toBe(
      fresh,
    );
  });

  it("ignores a token of another mailbox", async () => {
    await run("mailbox-a", pixel(createSentMessageOpenToken("mailbox-b")));
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("ignores a picture on another origin", async () => {
    const token = createSentMessageOpenToken("mailbox-a");
    await run("mailbox-a", pixel(token, "https://elsewhere.example.net"));
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("does nothing when several tokens are new", async () => {
    await run(
      "mailbox-a",
      pixel(createSentMessageOpenToken("mailbox-a")) +
        pixel(createSentMessageOpenToken("mailbox-a")),
    );
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("does nothing when the same token only repeats", async () => {
    const token = createSentMessageOpenToken("mailbox-a");
    await run("mailbox-a", pixel(token) + pixel(token));
    expect(prisma.sentMessageOpen.create).toHaveBeenCalledTimes(1);
  });

  it("creates nothing the second time the same message arrives", async () => {
    const token = createSentMessageOpenToken("mailbox-a");
    await run("mailbox-a", pixel(token));
    prisma.sentMessageOpen.findMany.mockResolvedValue([{ token }] as never);
    await run("mailbox-a", pixel(token));
    expect(prisma.sentMessageOpen.create).toHaveBeenCalledTimes(1);
  });

  it("creates nothing when read status is switched off", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      sentMessageOpenTrackingChoice: false,
      user: { email: "owner@example.com" },
    } as never);
    await run("mailbox-a", pixel(createSentMessageOpenToken("mailbox-a")));
    expect(prisma.sentMessageOpen.create).not.toHaveBeenCalled();
  });

  it("never throws, and logs no token, address or content", async () => {
    const token = createSentMessageOpenToken("mailbox-a");
    prisma.sentMessageOpen.create.mockRejectedValue(
      new Error(`insert failed for ${token}`),
    );
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => JSON.stringify(a) ?? String(a)).join(" "));
      });
    }

    await expect(
      run("mailbox-a", pixel(token), "hello secret body"),
    ).resolves.toBeUndefined();

    expect(lines.length).toBeGreaterThan(0);
    const output = lines.join("\n");
    expect(output).not.toContain(token);
    expect(output).not.toContain("secret body");
    expect(output).not.toContain("person@example.com");
    expect(output).not.toContain("Private subject");
  });
});

function pixel(token: string, origin = "https://app.example.com") {
  return `<img src="${origin}/t/${token}" width="1" height="1" alt="">`;
}

function run(emailAccountId: string, pixels: string, body = "hi") {
  return matchSentMessageOpen({
    emailAccountId,
    message: {
      id: "message-1",
      threadId: "thread-1",
      internalDate: SENT_AT,
      subject: "Private subject",
      headers: { from: "person@example.com", date: SENT_AT },
      textHtml: `<html><body><p>${body}</p>${pixels}</body></html>`,
    },
    logger: createTestLogger(),
  });
}
