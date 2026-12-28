import { createHash, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import type { PreparedOperation } from "@inboxzero/mail-core/operations";
import { getMockEmailProvider, getMockMessage } from "@/__tests__/helpers";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import type { FakeMailServer } from "@/utils/imap/fake-mail-server";

// The QStash route guard is the code under test, so the shared pass-through is off.
vi.unmock("@upstash/qstash/nextjs");

type Hook = (
  name: string,
  operation: string,
  args: unknown,
) => undefined | Promise<void>;

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  providers: new Map<string, EmailProvider>(),
  sessionUserId: null as string | null,
  prismaHook: null as Hook | null,
  redisHook: null as Hook | null,
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      String(key) in state.settings
        ? state.settings[String(key)]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  const memory = createMemoryRedis();
  return {
    redis: new Proxy(memory, {
      get(target, operation) {
        const call = Reflect.get(target, operation);
        if (typeof call !== "function") return call;
        return async (...args: unknown[]) => {
          await state.redisHook?.("redis", String(operation), args);
          return call.apply(target, args);
        };
      },
    }),
  };
});
vi.mock("@upstash/qstash", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@upstash/qstash")>()),
  Client: class {
    publishJSON = vi.fn().mockResolvedValue({ messageId: "made-up-message" });
    http = { request: vi.fn().mockResolvedValue({}) };
  },
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(
    async ({ emailAccountId }: { emailAccountId: string }) => {
      const provider = state.providers.get(emailAccountId);
      if (!provider) throw new Error("Not a mailbox of this test");
      return provider;
    },
  ),
}));
vi.mock("@/utils/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/auth")>()),
  auth: vi.fn(async () =>
    state.sessionUserId
      ? { user: { id: state.sessionUserId }, session: { id: "made-up" } }
      : null,
  ),
}));
// Lets a test hold a caller at a step, stall it or make one write fail, while
// the real Prisma call still runs.
vi.mock("@/utils/prisma", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/prisma")>();
  const client = original.default as unknown as Record<string, unknown>;
  const wrapped = new Proxy(client, {
    get(target, model) {
      const delegate = Reflect.get(target, model);
      if (typeof model !== "string" || model.startsWith("$")) return delegate;
      if (!delegate || typeof delegate !== "object") return delegate;
      return new Proxy(delegate as Record<string, unknown>, {
        get(inner, operation) {
          const call = Reflect.get(inner, operation);
          if (typeof call !== "function") return call;
          return (args: unknown) => {
            const held = state.prismaHook?.(model, String(operation), args);
            if (held) return held.then(() => call.call(inner, args));
            return call.call(inner, args);
          };
        },
      });
    },
  });
  return { ...original, default: wrapped };
});

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;
const CRON_SECRET = "made-up-cron-secret";
const CURRENT_SIGNING_KEY = "made-up-current-signing-key";
const NEXT_SIGNING_KEY = "made-up-next-signing-key";
const FORMS = [
  "new message",
  "mailbox draft",
  "file from another mailbox",
] as const;
type Form = (typeof FORMS)[number];
const AI_TOOLS = [
  "sendDraftForMcp",
  "sendDraftForMcp with sendAt",
  "sendEmailForMcp",
  "scheduleEmailForMcp",
  "sendMailForMcp",
] as const;
const MINUTE = 60 * 1000;

describe.skipIf(!RUN_DB_TESTS)(
  "scheduled and held letters send once (real database)",
  { timeout: 60_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let service: typeof import("@/utils/scheduled-email/service");
    let scheduledSends: typeof import("@/utils/mcp/scheduled-sends");
    let workflowTools: typeof import("@/utils/mcp/workflow-tools");
    let sendDraft: typeof import("@/utils/mcp/send-draft");
    let mailClient: typeof import("@/utils/mcp/mail-client");
    let operations: typeof import("@/utils/mail-api/operations");
    let cronRoute: typeof import("@/app/api/cron/scheduled-actions/route");
    let heldCallback: typeof import("@/app/api/scheduled-emails/execute/route").POST;
    let userScheduled: typeof import("@/app/api/user/scheduled-emails/route").POST;
    let messagesSend: typeof import("@/app/api/messages/send/route").POST;
    let memory: ReturnType<
      typeof import("@/utils/__mocks__/memory-redis").createMemoryRedis
    >;
    let logger: import("@/utils/logger").Logger;
    let internalApiKey: string;
    let people: Awaited<ReturnType<typeof seedPeople>>;
    let mailboxes: Map<string, FakeMailbox>;

    const emails = {
      home: "send-once-scheduled-home@example.com",
      other: "send-once-scheduled-other@example.com",
      stranger: "send-once-scheduled-stranger@example.com",
      imap: "send-once-scheduled-imap@example.com",
    };

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      service = await import("@/utils/scheduled-email/service");
      scheduledSends = await import("@/utils/mcp/scheduled-sends");
      workflowTools = await import("@/utils/mcp/workflow-tools");
      sendDraft = await import("@/utils/mcp/send-draft");
      mailClient = await import("@/utils/mcp/mail-client");
      operations = await import("@/utils/mail-api/operations");
      cronRoute = await import("@/app/api/cron/scheduled-actions/route");
      ({ POST: heldCallback } = await import(
        "@/app/api/scheduled-emails/execute/route"
      ));
      ({ POST: userScheduled } = await import(
        "@/app/api/user/scheduled-emails/route"
      ));
      ({ POST: messagesSend } = await import("@/app/api/messages/send/route"));
      memory = (await import("@/utils/redis"))
        .redis as unknown as typeof memory;
      logger = (await import("@/utils/logger")).createScopedLogger(
        "send-once-scheduled-test",
      );
      internalApiKey = (await import("@/env")).env.INTERNAL_API_KEY;
    });

    beforeEach(async () => {
      state.settings = {
        CRON_SECRET,
        NEXT_PUBLIC_EMAIL_SEND_ENABLED: true,
        QSTASH_TOKEN: undefined,
      };
      state.prismaHook = null;
      state.redisHook = null;
      memory.store.clear();
      await deletePeople();
      people = await seedPeople(prisma, emails);
      mailboxes = new Map(
        [people.home, people.other, people.stranger].map((id) => [
          id,
          createFakeMailbox(id),
        ]),
      );
      state.providers = new Map(
        [...mailboxes].map(([id, mailbox]) => [id, mailbox.provider]),
      );
      state.sessionUserId = people.userId;
    });

    afterAll(async () => {
      await deletePeople();
      await prisma.$disconnect();
    });

    describe.each(FORMS)("%s", (form) => {
      test("two cron runs at the same time send once", async () => {
        const row = await schedule(form);
        const gate = holdPrisma(isScheduledClaim, 2);
        await Promise.all([cron(), cron()]);
        expect(gate.arrived()).toBe(2);
        expect(letters()).toBe(1);
        await expectRow(row.id, "SENT");
      });

      test("a cron run after SENT sends nothing more", async () => {
        const row = await schedule(form);
        await cron();
        await expectRow(row.id, "SENT");
        await cron();
        expect(letters()).toBe(1);
      });

      test("a run stopped after the provider accepted is not sent again", async () => {
        const row = await schedule(form);
        stallPrisma(
          (name, operation, args) =>
            name === "emailSendOperation" &&
            operation === "update" &&
            dataOf(args).status === "SENT",
        );
        const stoppedRun = cron();
        await waitFor(() => letters() === 1);
        await ageLeases(row.id);
        state.prismaHook = null;

        await cron();
        await cron();
        expect(letters()).toBe(1);
        await expectRow(row.id, "UNCERTAIN");
        expect(await isStillRunning(stoppedRun)).toBe(true);
      });
    });

    test("a letter from another mailbox that stopped while copying is taken over and leaves once", async () => {
      const row = await schedule("file from another mailbox");
      const copying = mailbox(people.other);
      copying.stallAttachmentUpload = true;
      const stoppedRun = cron();
      await waitFor(() => copying.drafts.size === 1);
      await ageLeases(row.id);
      copying.stallAttachmentUpload = false;

      await cron();
      await cron();
      expect(letters()).toBe(1);
      expect(copying.drafts.size).toBe(0);
      await expectRow(row.id, "SENT");
      expect(await isStillRunning(stoppedRun)).toBe(true);
    });

    describe("held letters", () => {
      test("its callback twice sends once", async () => {
        const row = await hold();
        await callHeld(row.id);
        await callHeld(row.id);
        expect(letters()).toBe(1);
        await expectRow(row.id, "SENT");
      });

      test("its callback and the cron at the same time send once", async () => {
        const row = await hold();
        const gate = holdPrisma(isScheduledClaim, 2);
        await Promise.all([callHeld(row.id), cron()]);
        expect(gate.arrived()).toBe(2);
        expect(letters()).toBe(1);
      });

      test("not due, its callback sends nothing", async () => {
        const row = await hold({ due: false });
        await callHeld(row.id);
        expect(letters()).toBe(0);
        await expectRow(row.id, "PENDING");
      });
    });

    describe("send now through POST /api/user/scheduled-emails", () => {
      test("twice sends once", async () => {
        const input = letterInput("new message");
        await postScheduled(input);
        await postScheduled(input);
        expect(letters()).toBe(1);
        expect(await rowsOf(input.clientMutationId)).toEqual(["SENT"]);
      });

      test("in parallel with the cron sends once", async () => {
        const input = letterInput("new message");
        const gate = holdPrisma(isScheduledClaim, 2);
        const posted = postScheduled(input);
        await waitFor(() => gate.arrived() === 1);
        await Promise.all([posted, cron()]);
        expect(gate.arrived()).toBe(2);
        expect(letters()).toBe(1);
      });
    });

    describe("retry", () => {
      test("a FAILED letter asked twice sends once", async () => {
        const row = await schedule("new message", { status: "FAILED" });
        const gate = holdPrisma(
          (name, operation, args) =>
            name === "scheduledEmail" &&
            operation === "updateMany" &&
            dataOf(args).status === "PENDING",
          2,
        );
        const asked = await Promise.allSettled([
          service.retryScheduledEmail(people.home, row.id),
          service.retryScheduledEmail(people.home, row.id),
        ]);
        expect(gate.arrived()).toBe(2);
        state.prismaHook = null;
        await expect(
          service.retryScheduledEmail(people.home, row.id),
        ).rejects.toThrow();
        await cron();
        await cron();
        expect(asked.filter((a) => a.status === "fulfilled").length).toBe(1);
        expect(letters()).toBe(1);
      });

      test("an UNCERTAIN letter is refused and sends nothing", async () => {
        const row = await schedule("new message", { status: "UNCERTAIN" });
        await expect(
          service.retryScheduledEmail(people.home, row.id),
        ).rejects.toThrow();
        await cron();
        expect(letters()).toBe(0);
        await expectRow(row.id, "UNCERTAIN");
      });

      test("a FAILED letter whose send operation is UNCERTAIN is refused and sends nothing", async () => {
        const row = await schedule("new message", { status: "FAILED" });
        await prisma.emailSendOperation.create({
          data: {
            emailAccountId: people.home,
            clientMutationId: row.clientMutationId,
            payloadHash: "made-up",
            status: "UNCERTAIN",
          },
        });
        await expect(
          service.retryScheduledEmail(people.home, row.id),
        ).rejects.toThrow();
        await cron();
        expect(letters()).toBe(0);
        await expectRow(row.id, "FAILED");
      });

      test("in another person's mailbox is refused and sends nothing", async () => {
        const row = await schedule("new message", { status: "FAILED" });
        await expect(
          service.retryScheduledEmail(people.stranger, row.id),
        ).rejects.toThrow(
          new SafeError("This email cannot be retried safely."),
        );
        await cron();
        expect(letters()).toBe(0);
        await expectRow(row.id, "FAILED");
      });
    });

    describe("not due", () => {
      test("the cron sends nothing", async () => {
        const row = await schedule("new message", { due: false });
        await cron();
        expect(letters()).toBe(0);
        await expectRow(row.id, "PENDING");
      });
    });

    describe("cancelled", () => {
      test.each([
        "cancelScheduledSendForMcp",
        "cancelScheduledEmailForMcp",
      ])("through %s sends nothing", async (tool) => {
        const row = await schedule("new message", { due: false });
        await cancelForMcp(tool, people.userId, row.id);
        await makeDue(row.id);
        await cron();
        expect(letters()).toBe(0);
        await expectRow(row.id, "CANCELLED");
      });

      test("while the cron is held after reading the row: cancelled, nothing sent", async () => {
        const row = await schedule("new message");
        const gate = holdPrisma(isScheduledClaim, Number.POSITIVE_INFINITY);
        const run = cron();
        await waitFor(() => gate.arrived() === 1);
        await cancelForMcp("cancelScheduledSendForMcp", people.userId, row.id);
        gate.release();
        await run;
        expect(letters()).toBe(0);
        await expectRow(row.id, "CANCELLED");
      });

      test("while the provider is sending: refused, one letter", async () => {
        const row = await schedule("new message");
        const sending = mailbox(people.home);
        const release = sending.holdNextSend();
        const run = cron();
        await waitFor(() => sending.waitingSends === 1);
        await expect(
          cancelForMcp("cancelScheduledSendForMcp", people.userId, row.id),
        ).rejects.toThrow();
        release();
        await run;
        expect(letters()).toBe(1);
        await expectRow(row.id, "SENT");
      });

      test("in another person's mailbox is refused and the letter still leaves once", async () => {
        const row = await schedule("new message", { due: false });
        await expect(
          cancelForMcp(
            "cancelScheduledSendForMcp",
            people.strangerUserId,
            row.id,
          ),
        ).rejects.toThrow(
          new SafeError(
            "This email has started sending or is no longer scheduled.",
          ),
        );
        await expect(
          service.cancelScheduledEmail(people.stranger, row.id),
        ).rejects.toThrow(
          new SafeError(
            "This email has started sending or is no longer scheduled.",
          ),
        );
        await makeDue(row.id);
        await cron();
        expect(letters()).toBe(1);
        await expectRow(row.id, "SENT");
      });
    });

    describe("the same request id", () => {
      test("with other content is refused and the first letter leaves once", async () => {
        const input = letterInput("new message");
        await service.scheduleEmail(people.home, input);
        await expect(
          service.scheduleEmail(people.home, {
            ...input,
            email: { ...input.email, subject: "Made-up other subject" },
          }),
        ).rejects.toThrow();
        await cron();
        expect(letters()).toBe(1);
        expect(mailbox(people.home).sent[0]?.subject).toBe(input.email.subject);
      });

      test("asked again after it was cancelled is refused and sends nothing", async () => {
        const input = letterInput("new message", { due: false });
        const row = await service.scheduleEmail(people.home, input);
        await service.cancelScheduledEmail(people.home, row.id);
        await expect(
          service.scheduleEmail(people.home, input),
        ).rejects.toThrow();
        await makeDue(row.id);
        await cron();
        expect(letters()).toBe(0);
      });
    });

    describe("draft files changed after the yes", () => {
      test.each([
        "mailbox draft",
        "file from another mailbox",
      ] as const)("%s sends nothing", async (form) => {
        const row = await schedule(form);
        const draftId = payloadOf(row).email.providerDraftId ?? "";
        mailbox(people.home).addFile(draftId, "made-up-late-file.txt");
        await cron();
        expect(letters()).toBe(0);
        await expectRow(row.id, "FAILED");
      });
    });

    describe("sending from another person's mailbox", () => {
      test("scheduling is refused", async () => {
        const input = letterInput("new message");
        input.email.sendFrom = { emailAccountId: people.stranger };
        await expect(service.scheduleEmail(people.home, input)).rejects.toThrow(
          new SafeError("You can only send from your own mailboxes."),
        );
        await cron();
        expect(letters()).toBe(0);
      });

      test("a stored letter naming it sends nothing", async () => {
        const input = letterInput("new message");
        const row = await service.scheduleEmail(people.home, input);
        await prisma.scheduledEmail.update({
          where: { id: row.id },
          data: {
            payload: {
              ...input,
              email: {
                ...input.email,
                sendFrom: { emailAccountId: people.stranger },
              },
            },
          },
        });
        await cron();
        expect(letters()).toBe(0);
        await expectRow(row.id, "FAILED");
      });
    });

    describe("POST /api/messages/send with a mutationId", () => {
      test.each([
        "json",
        "multipart",
      ] as const)("%s twice in a row sends once", async (format) => {
        const body = durableBody();
        await postSend(body, format);
        await postSend(body, format);
        expect(letters()).toBe(1);
      });

      test.each([
        "json",
        "multipart",
      ] as const)("%s twice at the same time sends once", async (format) => {
        const body = durableBody();
        const gate = holdPrisma(
          (name, operation) =>
            name === "emailSendOperation" && operation === "create",
          2,
        );
        await Promise.all([postSend(body, format), postSend(body, format)]);
        expect(gate.arrived()).toBe(2);
        expect(letters()).toBe(1);
      });

      test("the same id with other content sends nothing more", async () => {
        const body = durableBody();
        await postSend(body, "json");
        const reused = await postSend(
          { ...body, email: { ...body.email, subject: "Made-up other" } },
          "json",
        );
        expect(reused).toMatchObject({ status: "rejected" });
        expect(letters()).toBe(1);
      });

      test("a request older than the retry window sends nothing", async () => {
        const body = durableBody({
          queuedAt: Date.now() - 31 * 24 * 60 * MINUTE,
        });
        const result = await postSend(body, "json");
        expect(result).toMatchObject({ status: "rejected" });
        expect(letters()).toBe(0);
      });

      test("for another person's mailbox sends nothing", async () => {
        state.sessionUserId = people.strangerUserId;
        const response = await messagesSend(
          sendRequest(durableBody(), "json", people.home),
          context(),
        );
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(letters()).toBe(0);
      });
    });

    describe("mail operations executor without sendAtMs", () => {
      test("twice in a row sends once", async () => {
        const operation = engineSend(people.home);
        await executor().execute(attempt(operation));
        await executor().execute(attempt(operation));
        expect(letters()).toBe(1);
      });

      test("twice at the same time sends once", async () => {
        const operation = engineSend(people.home);
        const gate = holdPrisma(
          (name, op) => name === "emailSendOperation" && op === "create",
          2,
        );
        await Promise.all([
          executor().execute(attempt(operation)),
          executor().execute(attempt(operation)),
        ]);
        expect(gate.arrived()).toBe(2);
        expect(letters()).toBe(1);
      });
    });

    describe("AI apps", () => {
      describe.each(AI_TOOLS)("%s", (tool) => {
        test("without a confirmationId stores nothing and sends nothing", async () => {
          const call = aiCall(tool);
          const preview = await call.run({});
          expect(preview).toMatchObject({ sent: false });
          await dueAll();
          await cron();
          expect(await countRows()).toBe(0);
          expect(letters()).toBe(0);
        });

        test("with it, twice in a row: one row and one letter", async () => {
          const call = aiCall(tool);
          const { confirmationId } = await call.run({});
          await call.run({ confirmationId });
          await call.run({ confirmationId });
          expect(await countRows()).toBe(1);
          await dueAll();
          await cron();
          await cron();
          expect(letters()).toBe(1);
        });

        test("with it, twice at the same time: one row and one letter", async () => {
          const call = aiCall(tool);
          const { confirmationId } = await call.run({});
          const gate = holdRedis(
            (_name, operation, args) =>
              operation === "set" &&
              String((args as unknown[])[0]).startsWith("mcp-send-used:"),
            2,
          );
          await Promise.all([
            call.run({ confirmationId }),
            call.run({ confirmationId }),
          ]);
          expect(gate.arrived()).toBe(2);
          expect(await countRows()).toBe(1);
          await dueAll();
          await cron();
          expect(letters()).toBe(1);
        });

        test("an expired confirmationId sends nothing", async () => {
          const call = aiCall(tool);
          const { confirmationId } = await call.run({});
          for (const key of memory.store.keys())
            if (key.startsWith("mcp-send-confirmation:"))
              memory.store.delete(key);
          const result = await call.run({ confirmationId });
          expect(result).toMatchObject({ sent: false });
          await dueAll();
          await cron();
          expect(await countRows()).toBe(0);
          expect(letters()).toBe(0);
        });

        test("changed content sends nothing", async () => {
          const call = aiCall(tool);
          const { confirmationId } = await call.run({});
          const result = await call.run({ confirmationId, changed: true });
          expect(result).toMatchObject({ sent: false });
          await dueAll();
          await cron();
          expect(await countRows()).toBe(0);
          expect(letters()).toBe(0);
        });

        test("another person's confirmationId sends nothing", async () => {
          const call = aiCall(tool);
          const { confirmationId } = await call.run({});
          const strangers = aiCall(tool, "stranger");
          await strangers.run({ confirmationId }).catch(() => undefined);
          await dueAll();
          await cron();
          expect(await countRows()).toBe(0);
          expect(letters()).toBe(0);
        });

        test("with sending switched off sends nothing", async () => {
          const call = aiCall(tool);
          const { confirmationId } = await call.run({});
          state.settings.NEXT_PUBLIC_EMAIL_SEND_ENABLED = false;
          await expect(call.run({ confirmationId })).rejects.toThrow();
          await dueAll();
          await cron();
          expect(await countRows()).toBe(0);
          expect(letters()).toBe(0);
        });
      });
    });

    describe("held-letter callback caller check", () => {
      test("without QSTASH_TOKEN a missing or wrong internal key sends nothing", async () => {
        const row = await hold();
        const missing = await heldCallback(heldRequest(row.id, {}), context());
        const wrong = await heldCallback(
          heldRequest(row.id, { "x-api-key": "made-up-wrong-key" }),
          context(),
        );
        expect([missing.status, wrong.status]).toEqual([401, 401]);
        expect(letters()).toBe(0);
        await expectRow(row.id, "PENDING");
      });

      describe("with QSTASH_TOKEN", () => {
        beforeEach(() => {
          state.settings.QSTASH_TOKEN = "made-up-qstash-token";
          state.settings.QSTASH_CURRENT_SIGNING_KEY = CURRENT_SIGNING_KEY;
          state.settings.QSTASH_NEXT_SIGNING_KEY = NEXT_SIGNING_KEY;
          vi.stubEnv("QSTASH_CURRENT_SIGNING_KEY", CURRENT_SIGNING_KEY);
          vi.stubEnv("QSTASH_NEXT_SIGNING_KEY", NEXT_SIGNING_KEY);
          return () => vi.unstubAllEnvs();
        });

        test("an unsigned or wrongly signed call sends nothing", async () => {
          const row = await hold();
          const body = JSON.stringify({ scheduledEmailId: row.id });
          const unsigned = await heldCallback(
            heldRequest(row.id, {}),
            context(),
          );
          const wronglySigned = await heldCallback(
            heldRequest(row.id, {
              "upstash-signature": await sign(body, "made-up-other-key"),
            }),
            context(),
          );
          expect(unsigned.status).toBeGreaterThanOrEqual(400);
          expect(wronglySigned.status).toBeGreaterThanOrEqual(400);
          expect(letters()).toBe(0);
          await expectRow(row.id, "PENDING");
        });

        test("one correctly signed call sends once", async () => {
          const row = await hold();
          const body = JSON.stringify({ scheduledEmailId: row.id });
          const response = await heldCallback(
            heldRequest(row.id, {
              "upstash-signature": await sign(body, CURRENT_SIGNING_KEY),
            }),
            context(),
          );
          expect(response.status).toBe(200);
          expect(letters()).toBe(1);
          await expectRow(row.id, "SENT");
        });
      });
    });

    describe("IMAP", () => {
      let server: FakeMailServer;
      let closeSource: () => Promise<void>;
      let imapAccountId: string;

      beforeEach(async () => {
        const { startFakeMailServer } = await import(
          "@/utils/imap/fake-mail-server"
        );
        const { createTestProvider } = await import(
          "@/utils/imap/test-helpers"
        );
        server = await startFakeMailServer();
        const imap = createTestProvider(server);
        closeSource = () => imap.source.close();
        imapAccountId = await seedMailbox(prisma, {
          userId: people.userId,
          email: emails.imap,
          provider: "imap",
        });
        state.providers.set(imapAccountId, imap.provider);
      });

      afterEach(async () => {
        await closeSource();
        await server.close();
      });

      test("a scheduled letter is delivered once", async () => {
        await service.scheduleEmail(imapAccountId, letterInput("new message"));
        await cron();
        await cron();
        expect(server.deliveries).toHaveLength(1);
      });

      test("an AI-app send without the yes delivers nothing, with it once", async () => {
        const send = (confirmationId?: string) =>
          workflowTools.sendEmailForMcp({
            userId: people.userId,
            emailAccountId: imapAccountId,
            to: "ada@example.com",
            subject: "Made-up plans",
            body: "Thursday works.",
            confirmationId,
            logger,
          });
        const { confirmationId } = (await send()) as { confirmationId: string };
        await dueAll();
        await cron();
        expect(server.deliveries).toHaveLength(0);

        await send(confirmationId);
        await send(confirmationId);
        await dueAll();
        await cron();
        await cron();
        expect(server.deliveries).toHaveLength(1);
      });

      test("a connection cut after the data is not sent again by the next cron", async () => {
        server.switches.cutAfterData = true;
        const row = await service.scheduleEmail(
          imapAccountId,
          letterInput("new message"),
        );
        await cron();
        expect(server.deliveries).toHaveLength(1);
        server.switches.cutAfterData = false;
        await cron();
        await cron();
        expect(server.deliveries).toHaveLength(1);
        await expectRow(row.id, "UNCERTAIN");
      });
    });

    // ---- helpers ----

    function letters() {
      return [...mailboxes.values()].reduce(
        (total, box) => total + box.sent.length,
        0,
      );
    }

    function mailbox(id: string) {
      const found = mailboxes.get(id);
      if (!found) throw new Error("No such fake mailbox");
      return found;
    }

    async function deletePeople() {
      await prisma.user.deleteMany({
        where: {
          email: { in: [emails.home, emails.stranger] },
        },
      });
    }

    async function countRows() {
      return prisma.scheduledEmail.count({
        where: { emailAccountId: { in: [people.home, people.stranger] } },
      });
    }

    async function rowsOf(clientMutationId: string) {
      const rows = await prisma.scheduledEmail.findMany({
        where: { emailAccountId: people.home, clientMutationId },
      });
      return rows.map((row) => row.status);
    }

    async function expectRow(id: string, status: string) {
      const row = await prisma.scheduledEmail.findUniqueOrThrow({
        where: { id },
      });
      expect(row.status).toBe(status);
    }

    async function makeDue(id: string) {
      await prisma.scheduledEmail.update({
        where: { id },
        data: { sendAt: new Date(Date.now() - 1000) },
      });
    }

    async function dueAll() {
      await prisma.scheduledEmail.updateMany({
        where: {
          emailAccountId: { in: [people.home, people.stranger, people.other] },
        },
        data: { sendAt: new Date(Date.now() - 1000) },
      });
      await prisma.scheduledEmail.updateMany({
        where: { emailAccount: { email: emails.imap } },
        data: { sendAt: new Date(Date.now() - 1000) },
      });
    }

    async function ageLeases(id: string) {
      const row = await prisma.scheduledEmail.findUniqueOrThrow({
        where: { id },
      });
      await prisma.scheduledEmail.update({
        where: { id },
        data: { processingStartedAt: new Date(Date.now() - 6 * MINUTE) },
      });
      await prisma.emailSendOperation.updateMany({
        where: {
          emailAccountId: row.emailAccountId,
          clientMutationId: row.clientMutationId,
        },
        data: { processingStartedAt: new Date(Date.now() - 3 * MINUTE) },
      });
    }

    function letterInput(form: Form, options: { due?: boolean } = {}) {
      const base = {
        clientMutationId: randomUUID(),
        threadId: null,
        messageIds: [] as string[],
        sendAt:
          options.due === false
            ? new Date(Date.now() + 60 * MINUTE).toISOString()
            : null,
        remindAt: null,
      };
      const email: {
        to: string;
        subject: string;
        messageHtml: string;
        providerDraftId?: string;
        confirmedAttachments?: string[];
        sendFrom?: { emailAccountId: string };
      } = {
        to: "ada@example.com",
        subject: `Made-up plans ${base.clientMutationId.slice(0, 8)}`,
        messageHtml: "<p>Thursday works.</p>",
      };
      if (form !== "new message") {
        const home = mailbox(people.home);
        const draftId = home.addDraft(email, ["made-up-agenda.txt"]);
        email.providerDraftId = draftId;
        email.confirmedAttachments = home.attachmentKeys(draftId);
      }
      if (form === "file from another mailbox")
        email.sendFrom = { emailAccountId: people.other };
      return { ...base, email };
    }

    async function schedule(
      form: Form,
      options: { due?: boolean; status?: "FAILED" | "UNCERTAIN" } = {},
    ) {
      const row = await service.scheduleEmail(
        people.home,
        letterInput(form, options),
      );
      if (!options.status) return row;
      return prisma.scheduledEmail.update({
        where: { id: row.id },
        data: { status: options.status },
      });
    }

    async function hold(options: { due?: boolean } = {}) {
      const input = letterInput("new message");
      return service.holdEmailForUndo({
        emailAccountId: people.home,
        input,
        sendAt:
          options.due === false
            ? new Date(Date.now() + 60 * MINUTE)
            : new Date(Date.now() - 1000),
        logger,
      });
    }

    // The cron reads the waiting rows of the whole database, oldest first.
    // Rows of other tests go first, so it reaches this test's rows and
    // leaves no one else's.
    async function cron() {
      await removeOtherWaitingRows(prisma, [
        people.userId,
        people.strangerUserId,
      ]);
      return cronRoute.GET(
        new NextRequest("http://localhost/api/cron/scheduled-actions", {
          headers: { authorization: `Bearer ${CRON_SECRET}` },
        }),
        context(),
      );
    }

    function callHeld(id: string) {
      return heldCallback(
        heldRequest(id, { "x-api-key": internalApiKey }),
        context(),
      );
    }

    function postScheduled(input: ReturnType<typeof letterInput>) {
      return userScheduled(
        new NextRequest("http://localhost/api/user/scheduled-emails", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-email-account-id": people.home,
          },
          body: JSON.stringify(input),
        }),
        context(),
      );
    }

    function cancelForMcp(tool: string, userId: string, id: string) {
      if (tool === "cancelScheduledSendForMcp")
        return scheduledSends.cancelScheduledSendForMcp({
          userId,
          scheduledEmailId: id,
        });
      return workflowTools.cancelScheduledEmailForMcp({ userId, id });
    }

    function durableBody(options: { queuedAt?: number } = {}) {
      return {
        mutationId: randomUUID(),
        queuedAt: options.queuedAt ?? Date.now(),
        threadId: "thread-1",
        messageIds: ["message-1"],
        email: {
          to: "ada@example.com",
          subject: "Re: Made-up plans",
          messageHtml: "<p>Thursday works.</p>",
          replyToEmail: { threadId: "thread-1", messageId: "message-1" },
        },
      };
    }

    async function postSend(
      body: ReturnType<typeof durableBody>,
      format: "json" | "multipart",
    ) {
      const response = await messagesSend(
        sendRequest(body, format, people.home),
        context(),
      );
      return response.json();
    }

    function executor() {
      return operations.createEmailProviderOperationExecutor({
        accountId: people.home,
        provider: mailbox(people.home).provider,
      });
    }

    function aiCall(
      tool: (typeof AI_TOOLS)[number],
      who: "home" | "stranger" = "home",
    ) {
      const userId = who === "home" ? people.userId : people.strangerUserId;
      const accountId = who === "home" ? people.home : people.stranger;
      const box = mailbox(accountId);
      const draftId = tool.startsWith("sendDraftForMcp")
        ? box.addDraft(
            {
              to: "ada@example.com",
              subject: "Made-up plans",
              messageHtml: "<p>Thursday works.</p>",
            },
            ["made-up-agenda.txt"],
          )
        : undefined;
      const sendAt = new Date(Date.now() + 60 * MINUTE).toISOString();
      return {
        run: async ({
          confirmationId,
          changed,
        }: {
          confirmationId?: string;
          changed?: boolean;
        }) => {
          const body = changed ? "Friday works better." : "Thursday works.";
          if (changed && draftId) box.setBody(draftId, `<p>${body}</p>`);
          const result = await runTool();
          return result as { confirmationId: string; sent: boolean };

          function runTool() {
            switch (tool) {
              case "sendDraftForMcp":
              case "sendDraftForMcp with sendAt":
                return sendDraft.sendDraftForMcp({
                  userId,
                  draftId: draftId ?? "",
                  confirmationId,
                  sendAt: tool === "sendDraftForMcp" ? undefined : sendAt,
                  logger,
                });
              case "sendEmailForMcp":
                return workflowTools.sendEmailForMcp({
                  userId,
                  to: "ada@example.com",
                  subject: "Made-up plans",
                  body,
                  confirmationId,
                  logger,
                });
              case "scheduleEmailForMcp":
                return workflowTools.scheduleEmailForMcp({
                  userId,
                  to: "ada@example.com",
                  subject: "Made-up plans",
                  body,
                  sendAt,
                  confirmationId,
                  logger,
                });
              case "sendMailForMcp":
                return mailClient.sendMailForMcp(
                  userId,
                  {
                    emailAccountId: accountId,
                    to: "ada@example.com",
                    subject: "Made-up plans",
                    body,
                    mutationId: randomUUID(),
                    confirmationId,
                  } as Parameters<typeof mailClient.sendMailForMcp>[1],
                  logger,
                );
            }
          }
        },
      };
    }
  },
);

function isScheduledClaim(name: string, operation: string, args: unknown) {
  return (
    name === "scheduledEmail" &&
    operation === "updateMany" &&
    dataOf(args).status === "PROCESSING"
  );
}

function dataOf(args: unknown) {
  return ((args as { data?: Record<string, unknown> })?.data ?? {}) as Record<
    string,
    unknown
  >;
}

// Holds every matching call until `parties` of them have arrived, so each has
// read the row before any of them writes.
function holdPrisma(
  matches: (name: string, operation: string, args: unknown) => boolean,
  parties: number,
) {
  const gate = barrier(parties);
  state.prismaHook = (name, operation, args) =>
    matches(name, operation, args) ? gate.arrive() : undefined;
  return gate;
}

function holdRedis(
  matches: (name: string, operation: string, args: unknown) => boolean,
  parties: number,
) {
  const gate = barrier(parties);
  state.redisHook = (name, operation, args) =>
    matches(name, operation, args) ? gate.arrive() : undefined;
  return gate;
}

// The call never returns, as when the process running it stops.
function stallPrisma(
  matches: (name: string, operation: string, args: unknown) => boolean,
) {
  state.prismaHook = (name, operation, args) =>
    matches(name, operation, args) ? new Promise<void>(() => {}) : undefined;
}

function barrier(parties: number) {
  let arrived = 0;
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    arrived: () => arrived,
    release: () => release(),
    arrive: async () => {
      arrived += 1;
      if (arrived >= parties) release();
      const timeout = setTimeout(() => release(), 10_000);
      await released;
      clearTimeout(timeout);
    },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs)
      throw new Error("Timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function isStillRunning(run: Promise<unknown>) {
  const pending = Symbol("pending");
  const first = await Promise.race([
    run,
    new Promise((resolve) => setTimeout(() => resolve(pending), 50)),
  ]);
  return first === pending;
}

function context() {
  return { params: Promise.resolve({}) };
}

function payloadOf(row: { payload: unknown }) {
  return row.payload as { email: { providerDraftId?: string } };
}

function heldRequest(id: string, headers: Record<string, string>) {
  return new NextRequest("http://localhost/api/scheduled-emails/execute", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ scheduledEmailId: id }),
  });
}

function sendRequest(
  body: object,
  format: "json" | "multipart",
  emailAccountId: string,
) {
  const url = "http://localhost/api/messages/send";
  const headers = { "x-email-account-id": emailAccountId };
  if (format === "json")
    return new NextRequest(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const form = new FormData();
  form.append("payload", JSON.stringify(body));
  return new NextRequest(url, { method: "POST", headers, body: form });
}

async function sign(body: string, key: string) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    body: createHash("sha256").update(body).digest("base64url"),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("Upstash")
    .setSubject("http://localhost/api/scheduled-emails/execute")
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 300)
    .sign(new TextEncoder().encode(key));
}

function engineSend(accountId: string): PreparedOperation {
  const operationId = randomUUID();
  return {
    key: { accountId, operationId },
    session: { accountId, generation: "g1" },
    authority: "backend",
    payloadHash: "hash",
    intent: {
      kind: "send",
      frozenDraftId: operationId,
      frozenDraftRevision: 1,
      to: ["ada@example.com"],
      cc: [],
      bcc: [],
      subject: "Re: Made-up plans",
      html: "<p>Thursday works.</p>",
      quotedHtml: "",
      replyToMessageId: "message-1",
      replyToConversationId: "thread-1",
      queuedAtMs: Date.now(),
    },
  };
}

function attempt(operation: PreparedOperation) {
  return {
    operation,
    attemptId: randomUUID(),
    signal: new AbortController().signal,
  };
}

type FakeDraft = {
  to: string;
  subject: string;
  messageHtml: string;
  files: { id: string; filename: string; content: Buffer }[];
};

type FakeMailbox = ReturnType<typeof createFakeMailbox>;

// A mailbox that keeps drafts and sent letters in memory. Sending a draft
// removes it, as a real mailbox does.
function createFakeMailbox(emailAccountId: string) {
  let counter = 0;
  const nextId = (prefix: string) =>
    `${prefix}-${emailAccountId.slice(-6)}-${++counter}`;
  const drafts = new Map<string, FakeDraft>();
  const sent: { subject: string; to: string }[] = [];
  const heldSends: (() => void)[] = [];
  const box = {
    drafts,
    sent,
    stallAttachmentUpload: false,
    waitingSends: 0,
    holdNextSend() {
      let release: () => void = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      heldSends.push(() => {
        box.waitingSends += 1;
      });
      pendingHold = released;
      return release;
    },
    addDraft(
      content: { to: string; subject: string; messageHtml: string },
      filenames: string[],
    ) {
      const id = nextId("draft");
      drafts.set(id, {
        ...content,
        files: filenames.map((filename) => ({
          id: nextId("file"),
          filename,
          content: Buffer.from(`Made-up content of ${filename}`),
        })),
      });
      return id;
    },
    addFile(draftId: string, filename: string) {
      requireDraft(draftId).files.push({
        id: nextId("file"),
        filename,
        content: Buffer.from("Made-up late content"),
      });
    },
    setBody(draftId: string, messageHtml: string) {
      requireDraft(draftId).messageHtml = messageHtml;
    },
    attachmentKeys(draftId: string) {
      return listFiles(draftId)
        .map((file) => `${file.id}|${file.filename}|${file.size}`)
        .sort();
    },
    provider: undefined as unknown as EmailProvider,
  };
  let pendingHold: Promise<void> | null = null;

  function requireDraft(id: string) {
    const draft = drafts.get(id);
    if (!draft) throw new Error("Made-up mailbox: draft not found");
    return draft;
  }

  function listFiles(draftId: string) {
    return requireDraft(draftId).files.map((file) => ({
      id: file.id,
      filename: file.filename,
      mimeType: "text/plain",
      size: file.content.length,
      disposition: "attachment" as const,
      messageId: draftId,
      providerAttachmentId: file.id,
    }));
  }

  async function deliver(letter: { subject: string; to: string }) {
    const hold = pendingHold;
    if (hold) {
      pendingHold = null;
      heldSends.shift()?.();
      await hold;
    }
    sent.push(letter);
    return { messageId: nextId("sent"), threadId: nextId("thread") };
  }

  box.provider = {
    ...getMockEmailProvider(),
    name: "google",
    async getMessage(id: string) {
      return getMockMessage({
        id,
        threadId: "thread-1",
        from: "ada@example.com",
        to: "me@example.com",
        subject: "Made-up plans",
        labelIds: ["SENT"],
      });
    },
    async getSentMessages() {
      return [];
    },
    async getDraft(id: string) {
      const draft = drafts.get(id);
      if (!draft) return null;
      return {
        ...getMockMessage({
          id,
          threadId: `thread-of-${id}`,
          to: draft.to,
          subject: draft.subject,
          textHtml: draft.messageHtml,
          textPlain: draft.messageHtml.replace(/<[^>]+>/g, ""),
        }),
        subject: draft.subject,
        headers: {
          to: draft.to,
          subject: draft.subject,
          from: "me@example.com",
          date: "",
        },
      };
    },
    async getDraftAttachments(id: string) {
      if (!drafts.has(id)) return null;
      return { messageId: id, attachments: listFiles(id) };
    },
    async getAttachment(_messageId: string, attachmentId: string) {
      for (const draft of drafts.values()) {
        const file = draft.files.find((f) => f.id === attachmentId);
        if (file)
          return {
            data: file.content.toString("base64"),
            size: file.content.length,
          };
      }
      throw new Error("Made-up mailbox: attachment not found");
    },
    async createDraft(content: {
      to: string;
      subject: string;
      messageHtml: string;
    }) {
      return { id: box.addDraft(content, []) };
    },
    async addDraftAttachment(
      draftId: string,
      file: { filename: string; content: Buffer },
    ) {
      if (box.stallAttachmentUpload) await new Promise(() => {});
      const id = nextId("file");
      requireDraft(draftId).files.push({
        id,
        filename: file.filename,
        content: file.content,
      });
      return {
        messageId: draftId,
        attachments: listFiles(draftId),
        attachmentId: id,
      };
    },
    async updateDraft(
      draftId: string,
      update: { to?: string; subject?: string; messageHtml?: string },
    ) {
      const draft = requireDraft(draftId);
      if (update.to !== undefined) draft.to = update.to;
      if (update.subject !== undefined) draft.subject = update.subject;
      if (update.messageHtml !== undefined)
        draft.messageHtml = update.messageHtml;
    },
    async deleteDraft(id: string) {
      return drafts.delete(id);
    },
    async sendDraft(id: string) {
      const draft = requireDraft(id);
      drafts.delete(id);
      return deliver({ subject: draft.subject, to: draft.to });
    },
    async sendEmailWithHtml(email: { subject: string; to: string }) {
      return deliver({ subject: email.subject, to: email.to });
    },
  } as unknown as EmailProvider;
  return box;
}

async function seedPeople(
  prisma: typeof import("@/utils/prisma").default,
  emails: { home: string; other: string; stranger: string },
) {
  const user = await prisma.user.create({ data: { email: emails.home } });
  const stranger = await prisma.user.create({
    data: { email: emails.stranger },
  });
  return {
    userId: user.id,
    strangerUserId: stranger.id,
    home: await seedMailbox(prisma, { userId: user.id, email: emails.home }),
    other: await seedMailbox(prisma, { userId: user.id, email: emails.other }),
    stranger: await seedMailbox(prisma, {
      userId: stranger.id,
      email: emails.stranger,
    }),
  };
}

async function seedMailbox(
  prisma: typeof import("@/utils/prisma").default,
  {
    userId,
    email,
    provider = "google",
  }: { userId: string; email: string; provider?: string },
) {
  const account = await prisma.account.create({
    data: {
      userId,
      provider,
      providerAccountId: `provider-${email}`,
      type: "oauth",
    },
  });
  const emailAccount = await prisma.emailAccount.create({
    data: { accountId: account.id, email, userId },
  });
  return emailAccount.id;
}

async function removeOtherWaitingRows(
  prisma: typeof import("@/utils/prisma").default,
  userIds: string[],
) {
  const others = { emailAccount: { userId: { notIn: userIds } } };
  await prisma.scheduledAction.deleteMany({
    where: { ...others, status: "PENDING" },
  });
  await prisma.scheduledEmail.deleteMany({
    where: { ...others, status: { in: ["PENDING", "PROCESSING"] } },
  });
}
