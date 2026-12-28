import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import { SafeError } from "@/utils/error";
import { createScopedLogger } from "@/utils/logger";
import { mockEmailSendOperationStore } from "@/__tests__/mocks/email-send-operation-store";
import {
  claimSendOnce,
  type createAttempt,
  findEmailSendOperation,
  sendClaimed,
} from "./send-once";

vi.mock("@/utils/prisma");

const logger = createScopedLogger("send-once-test");
const start = new Date("2026-12-01T10:00:00.000Z");
const minutes = (n: number) => new Date(start.getTime() + n * 60 * 1000);

let store: ReturnType<typeof mockEmailSendOperationStore>;

describe("send once", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    store = mockEmailSendOperationStore(prisma as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("claimSendOnce", () => {
    it("creates the record in stage copy", async () => {
      const claim = await claim1();

      expect(claim).toMatchObject({ status: "claimed", created: true });
      expect(store.rows).toMatchObject([
        { status: "PROCESSING", result: { stage: "copy" }, payloadHash: "h1" },
      ]);
    });

    it("answers in progress while another attempt's lease runs", async () => {
      await claim1();
      vi.setSystemTime(minutes(1));

      expect(await claim1({ found: await read() })).toEqual({
        status: "in_progress",
      });
    });

    it("takes over an expired record in stage copy with the new payload", async () => {
      await claim1();
      vi.setSystemTime(minutes(3));

      const claim = await claim1({ found: await read(), payloadHash: "h2" });

      expect(claim).toMatchObject({ status: "claimed", created: false });
      expect(store.rows[0]).toMatchObject({
        payloadHash: "h2",
        processingStartedAt: minutes(3),
      });
    });

    it("marks an expired record in stage send uncertain", async () => {
      await claim1();
      store.rows[0].result = { stage: "send" };
      vi.setSystemTime(minutes(3));

      expect(await claim1({ found: await read() })).toEqual({
        status: "uncertain",
      });
      expect(store.rows[0].status).toBe(EmailSendOperationStatus.UNCERTAIN);
    });

    it("answers sent and uncertain from the record", async () => {
      await claim1();
      store.rows[0].status = EmailSendOperationStatus.SENT;
      expect((await claim1({ found: await read() })).status).toBe("sent");
      store.rows[0].status = EmailSendOperationStatus.UNCERTAIN;
      expect((await claim1({ found: await read() })).status).toBe("uncertain");
    });

    it("refuses another payload under the same id when asked to", async () => {
      await claim1();

      expect(
        await claim1({
          found: await read(),
          payloadHash: "h2",
          rejectOtherPayload: true,
        }),
      ).toEqual({ status: "other_payload" });
    });

    it("lets one of two attempts that create at once win", async () => {
      const [first, second] = await Promise.all([claim1(), claim1()]);

      expect([first.status, second.status].sort()).toEqual([
        "claimed",
        "in_progress",
      ]);
      expect(store.rows).toHaveLength(1);
    });
  });

  describe("sendClaimed", () => {
    it("moves to stage send before sending and records SENT once accepted", async () => {
      const claim = await claimed();
      const stages: unknown[] = [];

      const outcome = await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend, onAccepted }) => {
          await beforeSend();
          stages.push(store.rows[0].result);
          await onAccepted({ messageId: "m1", threadId: "t1" });
          return { messageId: "m1", threadId: "t1" };
        },
      });

      expect(stages).toEqual([{ stage: "send" }]);
      expect(outcome).toEqual({
        status: "sent",
        result: { messageId: "m1", threadId: "t1" },
      });
      expect(store.rows[0]).toMatchObject({
        status: "SENT",
        result: { messageId: "m1", threadId: "t1" },
      });
    });

    it("sends nothing when another attempt took the record before the send", async () => {
      const claim = await claimed();
      vi.setSystemTime(minutes(3));
      await claim1({ found: await read() });
      const providerSend = vi.fn();

      const outcome = await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend }) => {
          await beforeSend();
          providerSend();
          return { messageId: "m1", threadId: "t1" };
        },
      });

      expect(outcome).toEqual({ status: "lost" });
      expect(providerSend).not.toHaveBeenCalled();
      expect(store.rows[0]).toMatchObject({
        status: "PROCESSING",
        result: { stage: "copy" },
      });
    });

    it("reports a failure before stage send as not sent and leaves the release to the caller", async () => {
      const claim = await claimed();

      const outcome = await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async () => {
          throw new Error("download failed");
        },
      });

      expect(outcome.status).toBe("not_sent");
      expect(store.rows).toHaveLength(1);
      expect(await claim.attempt.release()).toBe(true);
      expect(store.rows).toHaveLength(0);
    });

    it.each([
      ["a refusal before acceptance", new SafeError("Sending is disabled")],
      [
        "a client error",
        Object.assign(new Error("Bad request"), { status: 400 }),
      ],
      [
        "a rate limit",
        Object.assign(new Error("Rate limit exceeded"), {
          code: 429,
          status: 429,
        }),
      ],
      [
        "a sign-in problem",
        Object.assign(new Error("invalid_grant"), {
          response: { data: { error: "invalid_grant" } },
        }),
      ],
    ])("reports %s in stage send as not sent", async (_name, error) => {
      const claim = await claimed();

      const outcome = await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend }) => {
          await beforeSend();
          throw error;
        },
      });

      expect(outcome.status).toBe("not_sent");
      expect(store.rows[0].status).toBe("PROCESSING");
    });

    it.each([
      ["a timeout", Object.assign(new Error("timeout"), { status: 408 })],
      ["a server error", Object.assign(new Error("boom"), { status: 503 })],
      ["a dropped connection", new Error("socket hang up")],
    ])("marks %s in stage send uncertain", async (_name, error) => {
      const claim = await claimed();

      const outcome = await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend }) => {
          await beforeSend();
          throw error;
        },
      });

      expect(outcome.status).toBe("uncertain");
      expect(store.rows[0].status).toBe(EmailSendOperationStatus.UNCERTAIN);
    });

    it("answers sent when a step after the provider's yes fails", async () => {
      const claim = await claimed();

      const outcome = await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend, onAccepted }) => {
          await beforeSend();
          await onAccepted({ messageId: "m1", threadId: "t1" });
          throw new Error("lookup failed");
        },
      });

      expect(outcome).toEqual({
        status: "sent",
        result: { messageId: "m1", threadId: "t1" },
      });
      expect(store.rows[0].status).toBe("SENT");
    });

    it("records SENT on a record marked uncertain while the send ran", async () => {
      const claim = await claimed();

      await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend, onAccepted }) => {
          await beforeSend();
          vi.setSystemTime(minutes(3));
          await claim1({ found: await read() });
          expect(store.rows[0].status).toBe("UNCERTAIN");
          await onAccepted({ messageId: "m1", threadId: "t1" });
          return { messageId: "m1", threadId: "t1" };
        },
      });

      expect(store.rows[0].status).toBe("SENT");
    });

    it("updates the record with an id found after acceptance", async () => {
      const claim = await claimed();

      await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend, onAccepted }) => {
          await beforeSend();
          await onAccepted({ messageId: "", threadId: "t1" });
          return { messageId: "found-later", threadId: "t1" };
        },
      });

      expect(store.rows[0].result).toEqual({
        messageId: "found-later",
        threadId: "t1",
      });
    });

    it("answers sent when SENT cannot be saved", async () => {
      const claim = await claimed();
      prisma.emailSendOperation.updateMany.mockImplementation((async (args: {
        data: { status?: string };
      }) => {
        if (args.data.status === "SENT") throw new Error("database down");
        return store.updateMany(args as never);
      }) as never);

      const outcome = await sendClaimed({
        ...claim,
        provider: "google",
        logger,
        send: async ({ beforeSend, onAccepted }) => {
          await beforeSend();
          await onAccepted({ messageId: "m1", threadId: "t1" });
          return { messageId: "m1", threadId: "t1" };
        },
      });

      expect(outcome.status).toBe("sent");
    });
  });

  describe("a release that fails", () => {
    const failDeletes = (times: number) => {
      let left = times;
      prisma.emailSendOperation.deleteMany.mockImplementation((async (
        args: never,
      ) => {
        if (left > 0) {
          left -= 1;
          throw new Error("Made-up database outage");
        }
        return store.deleteMany(args);
      }) as never);
    };
    const sendOnce = async (sends: { count: number }) => {
      const claim = await claim1({ found: await read() });
      if (claim.status !== "claimed") return claim.status;
      const outcome = await sendClaimed({
        operationId: claim.operationId,
        attempt: claim.attempt,
        provider: "google",
        logger,
        send: async ({ beforeSend }) => {
          await beforeSend();
          sends.count += 1;
          return { messageId: "m1", threadId: "t1" };
        },
      });
      return outcome.status;
    };

    it("is tried once more, and the next attempt sends once", async () => {
      const sends = { count: 0 };
      const first = await claimed();
      failDeletes(1);

      expect(await first.attempt.release()).toBe(true);
      expect(store.rows).toHaveLength(0);
      expect(prisma.emailSendOperation.deleteMany).toHaveBeenCalledTimes(2);

      expect(await sendOnce(sends)).toBe("sent");
      expect(await sendOnce(sends)).toBe("sent");
      expect(sends.count).toBe(1);
    });

    it("that fails twice keeps the record in stage copy, which a later attempt takes over and sends once", async () => {
      const sends = { count: 0 };
      const first = await claimed();
      failDeletes(2);

      await expect(first.attempt.release()).rejects.toThrow(
        "Made-up database outage",
      );
      expect(prisma.emailSendOperation.deleteMany).toHaveBeenCalledTimes(2);
      expect(store.rows).toMatchObject([
        { status: "PROCESSING", result: { stage: "copy" } },
      ]);

      vi.setSystemTime(minutes(1));
      expect(await sendOnce(sends)).toBe("in_progress");
      vi.setSystemTime(minutes(3));
      expect(await sendOnce(sends)).toBe("sent");
      expect(await sendOnce(sends)).toBe("sent");
      expect(sends.count).toBe(1);
    });
  });

  describe("an attempt that lost the record", () => {
    it.each([
      ["release", (a: ReturnType<typeof createAttempt>) => a.release()],
      [
        "uncertain mark",
        (a: ReturnType<typeof createAttempt>) => a.markUncertain(),
      ],
      ["reset", (a: ReturnType<typeof createAttempt>) => a.resetToCopy()],
    ])("changes nothing with a %s", async (_name, act) => {
      const first = await claimed();
      vi.setSystemTime(minutes(3));
      await claim1({ found: await read(), payloadHash: "h2" });
      const before = structuredClone(store.rows);

      expect(await act(first.attempt)).toBe(false);
      expect(store.rows).toEqual(before);
    });
  });
});

async function read() {
  return findEmailSendOperation("account", "key");
}

function claim1(overrides: Partial<Parameters<typeof claimSendOnce>[0]> = {}) {
  return claimSendOnce({
    emailAccountId: "account",
    mutationId: "key",
    payloadHash: "h1",
    found: null,
    logger,
    ...overrides,
  });
}

async function claimed() {
  const claim = await claim1();
  if (claim.status !== "claimed") throw new Error("not claimed");
  return { operationId: claim.operationId, attempt: claim.attempt };
}
