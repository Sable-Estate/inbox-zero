import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  acquireOutboundMessageLock,
  clearOutboundMessageLock,
  claimFilingReplyAnswer,
  isMessageDone,
  markMessageMovedIn,
  readMessageMarks,
  withMessageProcessingLock,
  markOutboundMessageProcessed,
} from "@/utils/redis/message-processing";

vi.mock("node:crypto", () => ({
  randomUUID: vi.fn(() => "lock-uuid"),
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    set: vi.fn(),
    get: vi.fn(),
    eval: vi.fn(),
  },
}));

describe("message-processing redis locks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("releases only its own lock on any failure and preserves the error if Redis fails", async () => {
    const error = new Error("processing failed");
    vi.mocked(redis.set).mockResolvedValue("OK");
    vi.mocked(redis.eval).mockRejectedValue(new Error("Redis unavailable"));
    await expect(
      withMessageProcessingLock(
        { userEmail: "user@example.com", messageId: "message-1" },
        async () => {
          throw error;
        },
      ),
    ).rejects.toBe(error);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('redis.call("GET", KEYS[1]) ~= ARGV[1]'),
      ["processing-message:user@example.com:message-1"],
      ["lock-uuid"],
    );
  });

  it("does not clear a replacement owner's lock after its own lock expires", async () => {
    let currentToken = "lock-uuid";
    vi.mocked(redis.set).mockResolvedValue("OK");
    vi.mocked(redis.eval).mockImplementation(async (_script, _keys, args) => {
      if (currentToken !== args[0]) return 0;
      currentToken = "";
      return 1;
    });
    const error = new Error("processing failed after expiry");
    await expect(
      withMessageProcessingLock(
        { userEmail: "user@example.com", messageId: "message-1" },
        async () => {
          currentToken = "replacement-owner";
          throw error;
        },
      ),
    ).rejects.toBe(error);
    expect(currentToken).toBe("replacement-owner");
  });

  it("keeps successful messages deduped", async () => {
    vi.mocked(redis.set).mockResolvedValueOnce("OK").mockResolvedValue(null);
    const process = vi.fn().mockResolvedValue(undefined);
    const key = { userEmail: "user@example.com", messageId: "message-1" };
    expect(await withMessageProcessingLock(key, process)).toEqual({
      skipped: false,
    });
    expect(await withMessageProcessingLock(key, process)).toEqual({
      skipped: true,
    });
    expect(process).toHaveBeenCalledTimes(1);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("skips a concurrent run while processing is still in progress", async () => {
    vi.mocked(redis.set).mockResolvedValueOnce("OK").mockResolvedValue(null);
    const key = { userEmail: "user@example.com", messageId: "message-1" };
    const { promise, resolve } = Promise.withResolvers<void>();
    const first = withMessageProcessingLock(key, () => promise);
    const concurrent = vi.fn();
    expect(await withMessageProcessingLock(key, concurrent)).toEqual({
      skipped: true,
    });
    expect(concurrent).not.toHaveBeenCalled();
    resolve();
    await first;
  });

  it("tells a finished message from one whose lock is only held", async () => {
    const stored = new Map<string, unknown>();
    vi.mocked(redis.set).mockImplementation(async (key, value, options) => {
      if (options && "nx" in options && stored.has(key)) return null;
      stored.set(key, value);
      return "OK";
    });
    vi.mocked(redis.get).mockImplementation(
      async (key) => stored.get(key) ?? null,
    );
    const key = { userEmail: "user@example.com", messageId: "message-1" };
    const { promise, resolve } = Promise.withResolvers<void>();

    const first = withMessageProcessingLock(key, () => promise);
    expect(await withMessageProcessingLock(key, vi.fn())).toEqual({
      skipped: true,
    });
    expect(await isMessageDone(key)).toBe(false);
    resolve();
    await first;

    expect(await withMessageProcessingLock(key, vi.fn())).toEqual({
      skipped: true,
      alreadyDone: true,
    });
    expect(await isMessageDone(key)).toBe(true);
  });

  it("counts a message as done even if Redis can't mark it", async () => {
    vi.mocked(redis.set)
      .mockResolvedValueOnce("OK")
      .mockRejectedValue(new Error("Redis unavailable"));
    const key = { userEmail: "user@example.com", messageId: "message-1" };
    expect(await withMessageProcessingLock(key, vi.fn())).toEqual({
      skipped: false,
    });
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("lets a filing reply be answered once", async () => {
    vi.mocked(redis.set).mockResolvedValueOnce("OK").mockResolvedValue(null);
    const key = { emailAccountId: "account-1", messageId: "message-1" };
    expect(await claimFilingReplyAnswer(key)).toBe("lock-uuid");
    expect(await claimFilingReplyAnswer(key)).toBeNull();
  });

  it("acquires an outbound message lock and returns its token", async () => {
    vi.mocked(redis.set).mockResolvedValue("OK");

    const lockToken = await acquireOutboundMessageLock({
      emailAccountId: "account-1",
      messageId: "message-1",
    });

    expect(lockToken).toBe("lock-uuid");
    expect(redis.set).toHaveBeenCalledWith(
      "reply-tracker:outbound-message:account-1:message-1",
      "lock-uuid",
      { ex: 1800, nx: true },
    );
  });

  it("marks an outbound message as processed only when the lock is owned", async () => {
    vi.mocked(redis.eval).mockResolvedValue(1);

    const marked = await markOutboundMessageProcessed({
      emailAccountId: "account-1",
      messageId: "message-1",
      lockToken: "lock-token-1",
    });

    expect(marked).toBe(true);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('redis.call("SET"'),
      ["reply-tracker:outbound-message:account-1:message-1"],
      ["lock-token-1", "processed", "2592000"],
    );
  });

  it("clears an outbound message lock only when the lock is owned", async () => {
    vi.mocked(redis.eval).mockResolvedValue(1);

    const cleared = await clearOutboundMessageLock({
      emailAccountId: "account-1",
      messageId: "message-1",
      lockToken: "lock-token-1",
    });

    expect(cleared).toBe(true);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining('redis.call("DEL"'),
      ["reply-tracker:outbound-message:account-1:message-1"],
      ["lock-token-1"],
    );
  });
});

describe("message marks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const message = { userEmail: "user@example.com", messageId: "message-1" };

  it("reads both marks", async () => {
    vi.mocked(redis.get).mockImplementation(async (key) =>
      String(key).startsWith("message-moved-in:") ? "1" : null,
    );
    expect(await readMessageMarks(message)).toEqual({
      done: false,
      movedIn: true,
    });
  });

  it("throws when Redis can't tell, while isMessageDone says false", async () => {
    vi.mocked(redis.get).mockRejectedValue(new Error("Redis unavailable"));
    await expect(readMessageMarks(message)).rejects.toThrow(
      "Redis unavailable",
    );
    expect(await isMessageDone(message)).toBe(false);
  });

  it("keeps a failed write of the moved mark to itself", async () => {
    vi.mocked(redis.set).mockRejectedValue(new Error("Redis unavailable"));
    await expect(markMessageMovedIn(message)).resolves.toBeUndefined();
  });
});
