import type { gmail_v1 } from "@googleapis/gmail";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendDraft } from "./draft";

afterEach(() => vi.useRealTimers());

it("preserves an ambiguous draft send failure instead of retrying a consumed draft", async () => {
  vi.useFakeTimers();
  const failure = Object.assign(new Error("Service unavailable"), {
    code: 503,
  });
  const send = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockRejectedValue(
      Object.assign(new Error("Draft not found"), { code: 404 }),
    );
  const gmail = { users: { drafts: { send } } } as unknown as gmail_v1.Gmail;
  const result = sendDraft(gmail, "r-123").catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  expect(await result).toBe(failure);
  expect(send).toHaveBeenCalledOnce();
});

describe("sendDraft test sink", () => {
  afterEach(() => {
    delete process.env.EMAIL_TEST_SINK;
  });

  it("stores the redirected draft, then sends only its id", async () => {
    process.env.EMAIL_TEST_SINK = "catch-all@example.test";
    const raw = Buffer.from(
      "To: recipient@example.com\r\nSubject: Hello\r\n\r\nBody",
    ).toString("base64url");
    const get = vi.fn().mockResolvedValue({ data: { message: { raw } } });
    const update = vi.fn().mockResolvedValue({ data: {} });
    const send = vi
      .fn()
      .mockResolvedValue({ data: { id: "sent-1", threadId: "thread-1" } });
    const gmail = {
      users: { drafts: { get, update, send } },
    } as unknown as gmail_v1.Gmail;

    await expect(sendDraft(gmail, "r-123")).resolves.toEqual({
      messageId: "sent-1",
      threadId: "thread-1",
    });

    expect(update).toHaveBeenCalledWith({
      userId: "me",
      id: "r-123",
      requestBody: { message: { raw: expect.any(String) } },
    });
    const stored = Buffer.from(
      update.mock.calls[0][0].requestBody.message.raw,
      "base64url",
    ).toString();
    expect(stored).toContain("To: catch-all@example.test");
    expect(stored).toContain(
      "Subject: [Test recipients: to recipient@example.com] Hello",
    );
    expect(send).toHaveBeenCalledWith({
      userId: "me",
      requestBody: { id: "r-123" },
    });
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0],
    );
  });

  it("sends nothing when storing the redirected draft fails", async () => {
    process.env.EMAIL_TEST_SINK = "catch-all@example.test";
    const raw = Buffer.from("To: recipient@example.com\r\n\r\nBody").toString(
      "base64url",
    );
    const get = vi.fn().mockResolvedValue({ data: { message: { raw } } });
    const update = vi.fn().mockRejectedValue(new Error("Update failed"));
    const send = vi.fn();
    const gmail = {
      users: { drafts: { get, update, send } },
    } as unknown as gmail_v1.Gmail;

    await expect(sendDraft(gmail, "r-123")).rejects.toThrow("Update failed");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends only the draft id without fetching or updating when the sink is off", async () => {
    delete process.env.EMAIL_TEST_SINK;
    const get = vi.fn();
    const update = vi.fn();
    const send = vi
      .fn()
      .mockResolvedValue({ data: { id: "sent-1", threadId: "thread-1" } });
    const gmail = {
      users: { drafts: { get, update, send } },
    } as unknown as gmail_v1.Gmail;

    await sendDraft(gmail, "r-123");

    expect(get).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      userId: "me",
      requestBody: { id: "r-123" },
    });
  });
});
