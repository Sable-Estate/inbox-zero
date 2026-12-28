import { createHash } from "node:crypto";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { getMockEmailProvider, getMockMessage } from "@/__tests__/helpers";
import type { EmailProvider } from "@/utils/email/types";

// The QStash route guard is the code under test, so the shared pass-through is off.
vi.unmock("@upstash/qstash/nextjs");

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  sends: [] as { emailAccountId: string; kind: string }[],
  accounts: new Set<string>(),
  claimGate: null as null | { arrive: () => Promise<void> },
  beforeWrite: null as
    | null
    | ((model: string, operation: string, args: unknown) => void),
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
  return { redis: createMemoryRedis() };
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
      if (!state.accounts.has(emailAccountId))
        throw new Error("Not a mailbox of this test");
      return fakeProvider(emailAccountId);
    },
  ),
}));
// Lets a test hold a caller at the claim, or make one write fail, while the
// real Prisma call still runs.
vi.mock("@/utils/prisma", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/utils/prisma")>();
  const client = original.default as unknown as Record<string, unknown>;
  const wrapped = new Proxy(client, {
    get(target, model) {
      const delegate = Reflect.get(target, model);
      if (typeof model !== "string" || model.startsWith("$"))
        return typeof delegate === "function"
          ? delegate.bind(target)
          : delegate;
      if (!delegate || typeof delegate !== "object") return delegate;
      return new Proxy(delegate as Record<string, unknown>, {
        get(inner, operation) {
          const call = Reflect.get(inner, operation);
          if (typeof call !== "function") return call;
          return (args: unknown) => {
            state.beforeWrite?.(model, String(operation), args);
            return call.call(inner, args);
          };
        },
      });
    },
  });
  return { ...original, default: wrapped };
});
vi.mock("@/utils/scheduled-actions/scheduler", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/utils/scheduled-actions/scheduler")
    >();
  return {
    ...actual,
    markQStashActionAsExecuting: async (id: string) => {
      await state.claimGate?.arrive();
      return actual.markQStashActionAsExecuting(id);
    },
  };
});

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;
const CRON_SECRET = "made-up-cron-secret";
const CURRENT_SIGNING_KEY = "made-up-current-signing-key";
const NEXT_SIGNING_KEY = "made-up-next-signing-key";
const SENDING_TYPES = ["REPLY", "SEND_EMAIL", "FORWARD"] as const;
type SendingType = (typeof SENDING_TYPES)[number];

describe.skipIf(!RUN_DB_TESTS)(
  "delayed rule actions send once (real database)",
  { timeout: 60_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let callback: typeof import("@/app/api/scheduled-actions/execute/route").POST;
    let cronGet: typeof import("@/app/api/cron/scheduled-actions/route").GET;
    let cronPost: typeof import("@/app/api/cron/scheduled-actions/route").POST;
    let internalApiKey: string;
    let emailAccountId: string;
    let ruleId: string;

    const accountEmail = "send-once-delayed-actions@example.com";

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      ({ POST: callback } = await import(
        "@/app/api/scheduled-actions/execute/route"
      ));
      ({ GET: cronGet, POST: cronPost } = await import(
        "@/app/api/cron/scheduled-actions/route"
      ));
      internalApiKey = (await import("@/env")).env.INTERNAL_API_KEY;
    });

    beforeEach(async () => {
      state.settings = {
        CRON_SECRET,
        NEXT_PUBLIC_EMAIL_SEND_ENABLED: true,
        QSTASH_TOKEN: undefined,
      };
      state.sends = [];
      state.claimGate = null;
      state.beforeWrite = null;
      await prisma.user.deleteMany({ where: { email: accountEmail } });
      ({ emailAccountId, ruleId } = await seedAccount(prisma, accountEmail));
      state.accounts = new Set([emailAccountId]);
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email: accountEmail } });
      await prisma.$disconnect();
    });

    describe.each(SENDING_TYPES)("%s", (actionType) => {
      test("callback twice in a row sends once", async () => {
        const id = await seedAction(actionType);
        await callCallback(id);
        await callCallback(id);
        expect(sentCount()).toBe(1);
        await expectStatus(id, "COMPLETED");
      });

      test("cron twice in a row sends once", async () => {
        const id = await seedAction(actionType);
        await callCron();
        await callCron();
        expect(sentCount()).toBe(1);
        await expectStatus(id, "COMPLETED");
      });

      test("callback twice at the same time sends once", async () => {
        const id = await seedAction(actionType);
        state.claimGate = barrier(2);
        await Promise.all([callCallback(id), callCallback(id)]);
        expect(sentCount()).toBe(1);
        await expectStatus(id, "COMPLETED");
      });

      test("cron twice at the same time sends once", async () => {
        const id = await seedAction(actionType);
        state.claimGate = barrier(2);
        await Promise.all([callCron(), callCron()]);
        expect(sentCount()).toBe(1);
        await expectStatus(id, "COMPLETED");
      });

      test("callback and cron at the same time send once", async () => {
        const id = await seedAction(actionType);
        state.claimGate = barrier(2);
        await Promise.all([callCallback(id), callCron()]);
        expect(sentCount()).toBe(1);
        await expectStatus(id, "COMPLETED");
      });

      test.each([
        "callback",
        "cron",
      ] as const)("%s again after the provider accepted and the write after it failed sends nothing more", async (entry) => {
        const id = await seedAction(actionType);
        failCompletedWriteOnce(id);
        await runEntry(entry, id);
        expect(sentCount()).toBe(1);

        await runEntry(entry, id);
        await runEntry(entry === "cron" ? "callback" : "cron", id);
        expect(sentCount()).toBe(1);
        // The letter left; the row that could not be written COMPLETED ends
        // FAILED, and nothing runs it again.
        await expectStatus(id, "FAILED");
      });

      test.each([
        "CANCELLED",
        "EXECUTING",
        "COMPLETED",
        "FAILED",
      ] as const)("a %s row sends nothing through either entry", async (status) => {
        const id = await seedAction(actionType, { status });
        await callCallback(id);
        await callCron();
        expect(sentCount()).toBe(0);
        await expectStatus(id, status);
      });

      test("cron before its time sends nothing", async () => {
        const id = await seedAction(actionType, {
          scheduledFor: new Date(Date.now() + 60 * 60 * 1000),
        });
        await callCron();
        expect(sentCount()).toBe(0);
        await expectStatus(id, "PENDING");
      });

      test.each([
        ["an organization rule", true],
        ["a rule of unknown origin", null],
      ] as const)("the blocked action of %s sends nothing through either entry", async (_label, fromOrganizationRule) => {
        const first = await seedAction(actionType, { fromOrganizationRule });
        const second = await seedAction(actionType, { fromOrganizationRule });
        await callCallback(first);
        await callCron();
        expect(sentCount()).toBe(0);
        await expectStatus(first, "CANCELLED");
        await expectStatus(second, "CANCELLED");
      });

      test("with sending switched off nothing leaves through either entry", async () => {
        state.settings.NEXT_PUBLIC_EMAIL_SEND_ENABLED = false;
        const first = await seedAction(actionType);
        const second = await seedAction(actionType);
        await callCallback(first);
        await callCron();
        expect(sentCount()).toBe(0);
        await expectStatus(first, "FAILED");
        await expectStatus(second, "FAILED");
      });
    });

    describe("cron caller check", () => {
      test("GET and POST without the secret send nothing", async () => {
        const id = await seedAction("REPLY");
        const url = "http://localhost/api/cron/scheduled-actions";
        const responses = [
          await cronGet(new NextRequest(url), context()),
          await cronGet(
            new NextRequest(url, {
              headers: { authorization: "Bearer made-up-wrong-secret" },
            }),
            context(),
          ),
          await cronPost(
            new NextRequest(url, { method: "POST", body: "{}" }),
            context(),
          ),
          await cronPost(
            new NextRequest(url, {
              method: "POST",
              body: JSON.stringify({ CRON_SECRET: "made-up-wrong-secret" }),
            }),
            context(),
          ),
        ];
        expect(responses.map((response) => response.status)).toEqual([
          401, 401, 401, 401,
        ]);
        expect(sentCount()).toBe(0);
        await expectStatus(id, "PENDING");
      });

      test("POST with the secret sends once", async () => {
        await seedAction("REPLY");
        const response = await cronPost(
          new NextRequest("http://localhost/api/cron/scheduled-actions", {
            method: "POST",
            body: JSON.stringify({ CRON_SECRET }),
          }),
          context(),
        );
        expect(response.status).toBe(200);
        expect(sentCount()).toBe(1);
      });

      test("with QSTASH_TOKEN the cron leaves delayed actions to the callback", async () => {
        state.settings.QSTASH_TOKEN = "made-up-qstash-token";
        const id = await seedAction("REPLY");
        await callCron();
        expect(sentCount()).toBe(0);
        await expectStatus(id, "PENDING");
      });
    });

    describe("callback caller check", () => {
      test("without QSTASH_TOKEN a missing or wrong internal key sends nothing", async () => {
        const id = await seedAction("REPLY");
        const missing = await callback(callbackRequest(id, {}), context());
        const wrong = await callback(
          callbackRequest(id, { "x-api-key": "made-up-wrong-key" }),
          context(),
        );
        expect([missing.status, wrong.status]).toEqual([401, 401]);
        expect(sentCount()).toBe(0);
        await expectStatus(id, "PENDING");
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
          const id = await seedAction("REPLY");
          const body = JSON.stringify({ scheduledActionId: id });
          const unsigned = await callback(callbackRequest(id, {}), context());
          const wronglySigned = await callback(
            callbackRequest(id, {
              "upstash-signature": await sign(body, "made-up-other-key"),
            }),
            context(),
          );
          expect(unsigned.status).toBeGreaterThanOrEqual(400);
          expect(wronglySigned.status).toBeGreaterThanOrEqual(400);
          expect(sentCount()).toBe(0);
          await expectStatus(id, "PENDING");
        });

        test("one correctly signed call sends once", async () => {
          const id = await seedAction("REPLY");
          const body = JSON.stringify({ scheduledActionId: id });
          const response = await callback(
            callbackRequest(id, {
              "upstash-signature": await sign(body, CURRENT_SIGNING_KEY),
            }),
            context(),
          );
          expect(response.status).toBe(200);
          expect(sentCount()).toBe(1);
          await expectStatus(id, "COMPLETED");
        });
      });
    });

    function sentCount() {
      return state.sends.filter(
        (send) => send.emailAccountId === emailAccountId,
      ).length;
    }

    async function expectStatus(id: string, status: string) {
      const row = await prisma.scheduledAction.findUniqueOrThrow({
        where: { id },
      });
      expect(row.status).toBe(status);
    }

    async function seedAction(
      actionType: SendingType,
      options: {
        status?: "PENDING" | "CANCELLED" | "EXECUTING" | "COMPLETED" | "FAILED";
        scheduledFor?: Date;
        fromOrganizationRule?: boolean | null;
      } = {},
    ) {
      const messageId = `message-${crypto.randomUUID()}`;
      const executedRule = await prisma.executedRule.create({
        data: {
          emailAccountId,
          ruleId,
          threadId: "thread-1",
          messageId,
          status: "APPLYING",
          automated: true,
          fromOrganizationRule:
            options.fromOrganizationRule === undefined
              ? false
              : options.fromOrganizationRule,
        },
      });
      const action = await prisma.scheduledAction.create({
        data: {
          executedRuleId: executedRule.id,
          emailAccountId,
          actionType,
          messageId,
          threadId: "thread-1",
          scheduledFor: options.scheduledFor ?? new Date(Date.now() - 1000),
          status: options.status ?? "PENDING",
          subject: "Made-up subject",
          content: "Made-up reply text.",
          to: actionType === "REPLY" ? null : "kim@example.com",
        },
      });
      return action.id;
    }

    function failCompletedWriteOnce(id: string) {
      let failed = false;
      state.beforeWrite = (model, operation, args) => {
        const write = args as {
          where?: { id?: string };
          data?: { status?: string };
        };
        if (
          !failed &&
          model === "scheduledAction" &&
          operation === "update" &&
          write.where?.id === id &&
          write.data?.status === "COMPLETED"
        ) {
          failed = true;
          throw new Error("Made-up database outage after the send");
        }
      };
    }

    async function runEntry(entry: "callback" | "cron", id: string) {
      if (entry === "callback") return callCallback(id);
      return callCron();
    }

    function callCallback(id: string) {
      return callback(
        callbackRequest(id, { "x-api-key": internalApiKey }),
        context(),
      );
    }

    // The cron reads the waiting rows of the whole database, oldest first.
    // Rows of other tests go first, so it reaches this test's rows and
    // leaves no one else's.
    async function callCron() {
      await removeOtherWaitingRows(prisma, [emailAccountId]);
      return cronGet(
        new NextRequest("http://localhost/api/cron/scheduled-actions", {
          headers: { authorization: `Bearer ${CRON_SECRET}` },
        }),
        context(),
      );
    }
  },
);

function callbackRequest(id: string, headers: Record<string, string>) {
  return new NextRequest("http://localhost/api/scheduled-actions/execute", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ scheduledActionId: id }),
  });
}

function context() {
  return { params: Promise.resolve({}) };
}

async function sign(body: string, key: string) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    body: createHash("sha256").update(body).digest("base64url"),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("Upstash")
    .setSubject("http://localhost/api/scheduled-actions/execute")
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 300)
    .sign(new TextEncoder().encode(key));
}

// Releases every caller only once all of them have read the row and reached the claim.
function barrier(parties: number) {
  let arrived = 0;
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    arrive: async () => {
      arrived += 1;
      if (arrived >= parties) release();
      const timeout = setTimeout(() => release(), 10_000);
      await released;
      clearTimeout(timeout);
      if (arrived < parties)
        throw new Error(
          `Only ${arrived} of ${parties} callers reached the claim`,
        );
    },
  };
}

function fakeProvider(emailAccountId: string): EmailProvider {
  const record = (kind: string) => {
    state.sends.push({ emailAccountId, kind });
    return { messageId: `sent-${state.sends.length}`, threadId: "thread-1" };
  };
  return {
    ...getMockEmailProvider(),
    name: "google",
    async getMessage(id) {
      return getMockMessage({
        id,
        threadId: "thread-1",
        from: "ada@example.com",
        to: "me@example.com",
        subject: "Plans",
        snippet: "Are you free on Thursday?",
        textPlain: "Are you free on Thursday?",
      });
    },
    replyToEmail: vi.fn(async () => record("reply")),
    sendEmail: vi.fn(async () => record("send")),
    forwardEmail: vi.fn(async () => record("forward")),
  } as EmailProvider;
}

async function seedAccount(
  prisma: typeof import("@/utils/prisma").default,
  email: string,
) {
  const user = await prisma.user.create({ data: { email } });
  const account = await prisma.account.create({
    data: {
      userId: user.id,
      provider: "google",
      providerAccountId: `provider-${email}`,
      type: "oauth",
    },
  });
  const emailAccount = await prisma.emailAccount.create({
    data: { accountId: account.id, email, userId: user.id },
  });
  // The rule holds the actions the waiting rows were written from, so the
  // check that a rule still holds its waiting action lets them run.
  const rule = await prisma.rule.create({
    data: {
      name: "Made-up rule",
      emailAccountId: emailAccount.id,
      actions: {
        create: SENDING_TYPES.map((type) => ({
          type,
          subject: "Made-up subject",
          content: "Made-up reply text.",
          to: type === "REPLY" ? null : "kim@example.com",
          delayInMinutes: 60,
        })),
      },
    },
  });
  return { emailAccountId: emailAccount.id, ruleId: rule.id };
}

async function removeOtherWaitingRows(
  prisma: typeof import("@/utils/prisma").default,
  emailAccountIds: string[],
) {
  const others = { emailAccountId: { notIn: emailAccountIds } };
  await prisma.scheduledAction.deleteMany({
    where: { ...others, status: "PENDING" },
  });
  await prisma.scheduledEmail.deleteMany({
    where: { ...others, status: { in: ["PENDING", "PROCESSING"] } },
  });
}
