import type { Message } from "@microsoft/microsoft-graph-types";
import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import type { OutlookClient } from "@/utils/outlook/client";
import { sendEmailWithHtml } from "./mail";

vi.mock("@/utils/mail", () => ({ ensureEmailSendingEnabled: vi.fn() }));
vi.mock("@/utils/sleep", () => ({ sleep: vi.fn(async () => undefined) }));

const body = {
  to: "ann@example.com",
  subject: "Re: Plan",
  messageHtml: "<p>Hello</p>",
  replyToEmail: {
    headerMessageId: "<orig@example.com>",
    references: "<root@example.com>",
  },
};

describe("Outlook send from another mailbox", () => {
  it("answers the message found by its internet message id in the chosen mailbox", async () => {
    const { client, calls } = createClient({ found: "own-message" });

    await sendEmailWithHtml(client, body, createTestLogger());

    expect(calls).toContain("POST /me/messages/own-message/createReply");
    expect(calls).toContain("POST /me/messages/reply-1/send");
    expect(calls).not.toContain("POST /me/messages");
  });

  it("sends a new message when the chosen mailbox does not hold it, without an error", async () => {
    const { client, calls } = createClient({ found: undefined });

    await expect(
      sendEmailWithHtml(client, body, createTestLogger()),
    ).resolves.toMatchObject({ id: "new-1" });

    expect(calls).toContain("POST /me/messages");
    expect(calls.some((call) => call.includes("createReply"))).toBe(false);
  });

  it("falls through to a new message when the found message is gone by the time of the reply", async () => {
    const { client, calls } = createClient({
      found: "own-message",
      createReplyError: Object.assign(new Error("gone"), {
        code: "ErrorItemNotFound",
      }),
    });

    await sendEmailWithHtml(client, body, createTestLogger());

    expect(calls).toContain("POST /me/messages");
    expect(calls).toContain("POST /me/messages/new-1/send");
  });

  it("does not hide other errors", async () => {
    const { client } = createClient({
      found: "own-message",
      createReplyError: new Error("boom"),
    });
    await expect(
      sendEmailWithHtml(client, body, createTestLogger()),
    ).rejects.toThrow("boom");
  });

  it("leaves a reply that carries a message id exactly as before", async () => {
    const { client, calls } = createClient({ found: "other" });
    await sendEmailWithHtml(
      client,
      {
        ...body,
        replyToEmail: { ...body.replyToEmail, threadId: "t", messageId: "m1" },
      },
      createTestLogger(),
    );
    expect(calls[0]).toBe("POST /me/messages/m1/createReply");
    expect(calls.some((call) => call.startsWith("GET"))).toBe(false);
  });
});

function createClient({
  found,
  createReplyError,
}: {
  found?: string;
  createReplyError?: Error;
}) {
  const calls: string[] = [];
  const api = vi.fn((path: string) => {
    const request = {
      filter: vi.fn(() => request),
      select: vi.fn(() => request),
      top: vi.fn(() => request),
      header: vi.fn(() => request),
      get: vi.fn(async () => {
        calls.push(`GET ${path}`);
        return { value: found ? [{ id: found }] : [] };
      }),
      patch: vi.fn(async () => {
        calls.push(`PATCH ${path}`);
        return {};
      }),
      post: vi.fn(async () => {
        calls.push(`POST ${path}`);
        if (path.endsWith("/createReply")) {
          if (createReplyError) throw createReplyError;
          return { id: "reply-1", conversationId: "c1" } as Message;
        }
        if (path === "/me/messages")
          return { id: "new-1", conversationId: "c2" } as Message;
        return {};
      }),
    };
    return request;
  });
  return {
    client: { getClient: () => ({ api }) } as unknown as OutlookClient,
    calls,
  };
}
