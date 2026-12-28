import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import { SafeError } from "@/utils/error";
import { createScopedLogger } from "@/utils/logger";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import type { EmailProvider } from "@/utils/email/types";
import { mockEmailSendOperationStore } from "@/__tests__/mocks/email-send-operation-store";
import { POST } from "./route";

vi.mock("@/utils/prisma");

const provider = vi.hoisted(() => ({ current: null as EmailProvider | null }));

vi.mock("@/utils/middleware", () => ({
  withEmailProvider:
    (_scope: string, handler: (request: NextRequest) => Promise<Response>) =>
    async (request: NextRequest) => {
      try {
        return await handler(
          Object.assign(request, {
            auth: { emailAccountId: "account-1", userId: "user-1" },
            logger: createScopedLogger("messages-forward-test"),
            emailProvider: provider.current,
          }),
        );
      } catch (error) {
        const { ZodError } = await import("zod");
        if (error instanceof ZodError)
          return Response.json({ error: "Invalid body" }, { status: 400 });
        if (error instanceof SafeError)
          return Response.json(
            { error: error.safeMessage },
            { status: error.statusCode ?? 400 },
          );
        return Response.json({ error: "Unexpected" }, { status: 500 });
      }
    },
}));

const MUTATION_ID = "0b5f2a61-7c1e-4e8a-9d3b-2c6f4a1e8b70";
const start = new Date("2026-12-01T10:00:00.000Z");

let store: ReturnType<typeof mockEmailSendOperationStore>;
let forwardEmail: ReturnType<typeof vi.fn>;
let getMessage: ReturnType<typeof vi.fn>;

describe("POST /api/messages/forward", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    store = mockEmailSendOperationStore(prisma as never);
    getMessage = vi.fn().mockResolvedValue({
      id: "source-1",
      threadId: "thread-1",
      headers: { subject: "Notes", from: "a@example.com" },
    });
    forwardEmail = vi.fn(async (_message, options) => {
      await options.finishHtml?.("<p>forwarded</p>");
      return { messageId: "sent-1" };
    });
    provider.current = createMockEmailProvider({
      getMessage,
      forwardEmail,
    } as Partial<EmailProvider>);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("without a mutation id", () => {
    it("forwards a repeated request once", async () => {
      const first = await forward(body());
      const second = await forward(body());

      expect(forwardEmail).toHaveBeenCalledTimes(1);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({
        success: true,
        threadId: "thread-1",
      });
      expect(await second.json()).toEqual({
        success: true,
        threadId: "thread-1",
      });
    });

    it("treats a missing and an empty cc, bcc and comment as the same request", async () => {
      await forward(body({ content: undefined }));
      await forward(body({ cc: "", bcc: null, content: "" }));

      expect(forwardEmail).toHaveBeenCalledTimes(1);
    });

    it("forwards two different requests", async () => {
      await forward(body());
      await forward(body({ to: "other@example.com" }));

      expect(forwardEmail).toHaveBeenCalledTimes(2);
    });

    it("answers 409 while the same forward is in progress", async () => {
      let release: () => void = () => {};
      forwardEmail.mockImplementationOnce(async (_message, options) => {
        await options.finishHtml?.("<p>forwarded</p>");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { messageId: "sent-1" };
      });

      const first = forward(body());
      await vi.waitFor(() => expect(forwardEmail).toHaveBeenCalledTimes(1));
      const second = await forward(body());
      release();

      expect(second.status).toBe(409);
      expect((await second.json()).error).toMatch(/already being forwarded/);
      expect((await first).status).toBe(200);
      expect(forwardEmail).toHaveBeenCalledTimes(1);
    });

    it("answers 409 and sends nothing again when the end is unknown, also after 2 minutes", async () => {
      forwardEmail.mockImplementationOnce(async (_message, options) => {
        await options.finishHtml?.("<p>forwarded</p>");
        throw Object.assign(new Error("socket hang up"), {
          code: "ECONNRESET",
        });
      });

      const first = await forward(body());
      vi.setSystemTime(new Date(start.getTime() + 3 * 60 * 1000));
      const second = await forward(body());

      expect(first.status).toBe(409);
      expect((await first.json()).error).toMatch(/Check your Sent folder/);
      expect(second.status).toBe(409);
      expect(forwardEmail).toHaveBeenCalledTimes(1);
      expect(store.rows).toHaveLength(1);
      expect(store.rows[0].status).toBe(EmailSendOperationStatus.UNCERTAIN);
    });

    it("releases the record when the provider refused before sending, so a retry sends", async () => {
      forwardEmail.mockRejectedValueOnce(
        new SafeError("Recipient address is required"),
      );

      const first = await forward(body());
      const second = await forward(body());

      expect(first.status).toBe(400);
      expect(second.status).toBe(200);
      expect(forwardEmail).toHaveBeenCalledTimes(2);
    });

    it("releases the record when the source message cannot be read", async () => {
      getMessage.mockRejectedValueOnce(
        Object.assign(new Error("Not found"), { status: 404 }),
      );

      const first = await forward(body());

      expect(first.status).toBe(500);
      expect(forwardEmail).not.toHaveBeenCalled();
      expect(store.rows).toHaveLength(0);
    });

    it("lets a deliberate second forward out after 2 minutes and keeps both records", async () => {
      await forward(body());
      vi.setSystemTime(new Date(start.getTime() + 2 * 60 * 1000 + 1));
      const second = await forward(body());

      expect(second.status).toBe(200);
      expect(forwardEmail).toHaveBeenCalledTimes(2);
      expect(store.rows).toHaveLength(2);
      expect(store.rows.map((row) => row.status)).toEqual([
        EmailSendOperationStatus.SENT,
        EmailSendOperationStatus.SENT,
      ]);
      const [old, fresh] = store.rows;
      expect(old.clientMutationId).toBe(`${fresh.clientMutationId}:${old.id}`);
      expect(fresh.clientMutationId).toMatch(/^forward:/);
    });

    it("takes over a stopped attempt that had not sent yet and forwards once", async () => {
      await seedStoppedRow(
        { stage: "copy" },
        new Date(start.getTime() - 3 * 60 * 1000),
      );

      const response = await forward(body());

      expect(response.status).toBe(200);
      expect(forwardEmail).toHaveBeenCalledTimes(1);
      expect(store.rows).toHaveLength(1);
      expect(store.rows[0].status).toBe(EmailSendOperationStatus.SENT);
    });

    it("marks a stopped attempt that may have sent as uncertain", async () => {
      await seedStoppedRow(
        { stage: "send" },
        new Date(start.getTime() - 3 * 60 * 1000),
      );

      const response = await forward(body());

      expect(response.status).toBe(409);
      expect(forwardEmail).not.toHaveBeenCalled();
      expect(store.rows[0].status).toBe(EmailSendOperationStatus.UNCERTAIN);
    });

    it("answers in progress for a stopped attempt whose lease still runs", async () => {
      await seedStoppedRow(
        { stage: "copy" },
        new Date(start.getTime() - 30 * 1000),
      );

      const response = await forward(body());

      expect(response.status).toBe(409);
      expect(forwardEmail).not.toHaveBeenCalled();
    });
  });

  describe("with a mutation id", () => {
    it("answers a repeat with the recorded result, also after the source message is gone", async () => {
      const first = await forward(body(withId()));
      getMessage.mockRejectedValue(new Error("Not found"));
      const second = await forward(body(withId()));

      expect(await first.json()).toEqual({
        status: "applied",
        result: { messageId: "sent-1", threadId: "thread-1" },
      });
      expect(await second.json()).toEqual({
        status: "already_applied",
        result: { messageId: "sent-1", threadId: "thread-1" },
      });
      expect(forwardEmail).toHaveBeenCalledTimes(1);
    });

    it("rejects other content under the same id", async () => {
      await forward(body(withId()));
      const second = await forward(body({ ...withId(), content: "Other" }));

      expect(await second.json()).toEqual({
        status: "rejected",
        error: "Mutation ID was reused",
      });
      expect(forwardEmail).toHaveBeenCalledTimes(1);
    });

    it("answers uncertain for an unknown end and never sends again", async () => {
      forwardEmail.mockImplementationOnce(async (_message, options) => {
        await options.finishHtml?.("<p>forwarded</p>");
        throw Object.assign(new Error("Gateway timeout"), { status: 504 });
      });

      const first = await forward(body(withId()));
      vi.setSystemTime(new Date(start.getTime() + 3 * 60 * 1000));
      const second = await forward(body(withId()));

      expect(await first.json()).toEqual({ status: "uncertain" });
      expect(await second.json()).toEqual({ status: "uncertain" });
      expect(forwardEmail).toHaveBeenCalledTimes(1);
    });

    it("rejects a queuedAt older than 30 days", async () => {
      const response = await forward(
        body({
          mutationId: MUTATION_ID,
          queuedAt: start.getTime() - 31 * 24 * 60 * 60 * 1000,
        }),
      );

      expect(await response.json()).toEqual({
        status: "rejected",
        error: "Queued email is too old to send safely",
      });
      expect(forwardEmail).not.toHaveBeenCalled();
      expect(store.rows).toHaveLength(0);
    });

    it("rejects a refusal before sending with its reason and releases the id", async () => {
      forwardEmail.mockRejectedValueOnce(
        new SafeError("Recipient address is required"),
      );

      const first = await forward(body(withId()));
      const second = await forward(body(withId()));

      expect(await first.json()).toEqual({
        status: "rejected",
        error: "Recipient address is required",
      });
      expect((await second.json()).status).toBe("applied");
      expect(forwardEmail).toHaveBeenCalledTimes(2);
    });

    it.each([
      [{ mutationId: MUTATION_ID }],
      [{ queuedAt: Date.now() }],
      [{ mutationId: "not-a-uuid", queuedAt: Date.now() }],
      [{ mutationId: MUTATION_ID, queuedAt: -1 }],
    ])("answers 400 for %o", async (extra) => {
      const response = await forward(body(extra));

      expect(response.status).toBe(400);
      expect(forwardEmail).not.toHaveBeenCalled();
    });
  });
});

function withId() {
  return { mutationId: MUTATION_ID, queuedAt: start.getTime() };
}

function body(extra: Record<string, unknown> = {}) {
  return {
    messageId: "source-1",
    to: "friend@example.com",
    content: "FYI",
    ...extra,
  };
}

function forward(payload: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/messages/forward", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({}) } as never,
  );
}

async function seedStoppedRow(result: { stage: "copy" | "send" }, at: Date) {
  // The key a request without an id gets: made by sending one and reading it.
  const probe = mockEmailSendOperationStore(prisma as never);
  await forward(body());
  const [{ clientMutationId, payloadHash }] = probe.rows;
  store = mockEmailSendOperationStore(prisma as never);
  forwardEmail.mockClear();
  store.rows.push({
    id: "stopped",
    createdAt: at,
    updatedAt: at,
    clientMutationId,
    payloadHash,
    status: EmailSendOperationStatus.PROCESSING,
    processingStartedAt: at,
    result,
    emailAccountId: "account-1",
  });
}
