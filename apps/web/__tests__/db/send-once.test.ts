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

vi.mock("server-only", () => ({}));

type Interceptor = (args: any, run: () => Promise<unknown>) => Promise<unknown>;

const control = vi.hoisted(() => ({
  provider: null as any,
  createProvider: null as null | (() => Promise<unknown>),
  intercept: new Map<string, Interceptor>(),
}));

// The real client; chosen calls can be stopped (never answer) or failed.
vi.mock("@/utils/prisma", async (importOriginal) => {
  const real = ((await importOriginal()) as { default: any }).default;
  const wrap = (model: string, delegate: any) =>
    new Proxy(delegate, {
      get(target, method: string) {
        const intercept = control.intercept.get(`${model}.${method}`);
        const original = target[method];
        if (!intercept || typeof original !== "function") return original;
        return (args: unknown) =>
          intercept(args, () => original.call(target, args));
      },
    });
  return {
    default: new Proxy(real, {
      get(target, property: string) {
        const value = target[property];
        return property === "chatMessage" || property === "emailSendOperation"
          ? wrap(property, value)
          : value;
      },
    }),
  };
});
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () =>
    control.createProvider ? control.createProvider() : control.provider,
  ),
}));
vi.mock("@/utils/middleware", () => ({
  withEmailProvider:
    (_scope: string, handler: (request: NextRequest) => Promise<Response>) =>
    async (request: NextRequest & { emailAccountId?: string }) => {
      const { SafeError } = await import("@/utils/error");
      const { createScopedLogger } = await import("@/utils/logger");
      try {
        return await handler(
          Object.assign(request, {
            auth: { emailAccountId: request.headers.get("x-account") ?? "" },
            logger: createScopedLogger("send-once-db-test"),
            emailProvider: control.provider,
          }),
        );
      } catch (error) {
        if (error instanceof SafeError)
          return Response.json(
            { error: error.safeMessage },
            { status: error.statusCode ?? 400 },
          );
        throw error;
      }
    },
}));

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;
const never = () => new Promise<never>(() => {});

describe.skipIf(!RUN_DB_TESTS)(
  "one confirmation sends one mail (real database)",
  { timeout: 60_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let confirm: typeof import("@/utils/actions/assistant-chat-confirmation").confirmAssistantEmailActionForAccount;
    let forwardRoute: typeof import("@/app/api/messages/forward/route").POST;
    let logger: import("@/utils/logger").Logger;
    let emailAccountId: string;
    let chatId: string;
    const accountEmail = "send-once-test@example.com";
    let realNow: number;

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      ({ confirmAssistantEmailActionForAccount: confirm } = await import(
        "@/utils/actions/assistant-chat-confirmation"
      ));
      ({ POST: forwardRoute } = await import(
        "@/app/api/messages/forward/route"
      ));
      logger = (await import("@/utils/logger")).createScopedLogger(
        "send-once-db-test",
      );
    });

    beforeEach(async () => {
      realNow = Date.now();
      control.intercept.clear();
      control.createProvider = null;
      control.provider = fakeProvider();
      await prisma.user.deleteMany({ where: { email: accountEmail } });
      ({ emailAccountId, chatId } = await seed(prisma, accountEmail));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email: accountEmail } });
      await prisma.$disconnect();
    });

    const later = (ms: number) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(realNow + ms);
    };
    const confirmSend = (contentOverride?: string) =>
      confirm({
        chatId,
        chatMessageId: "send-once-message",
        toolCallId: "tool-1",
        actionType: "send_email",
        contentOverride,
        emailAccountId,
        provider: "google",
        logger,
      });
    const operations = () =>
      prisma.emailSendOperation.findMany({
        where: { emailAccountId },
        orderBy: { createdAt: "asc" },
      });
    const draft = async () => {
      const message = await prisma.chatMessage.findUniqueOrThrow({
        where: { id: "send-once-message" },
      });
      return (message.parts as any[])[0].output;
    };
    const forward = (body: Record<string, unknown>) =>
      forwardRoute(
        new NextRequest("http://localhost/api/messages/forward", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-account": emailAccountId,
          },
          body: JSON.stringify({
            messageId: "source-1",
            to: "friend@example.com",
            content: "FYI",
            ...body,
          }),
        }),
        { params: Promise.resolve({}) } as never,
      );

    describe("assistant confirmations", () => {
      test("two confirmations at once send one mail", async () => {
        const results = await Promise.allSettled([
          confirmSend(),
          confirmSend(),
        ]);

        expect(control.provider.sends).toBe(1);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
        expect((await draft()).confirmationState).toBe("confirmed");
      });

      test("a second confirmation that arrives while the first is sending sends nothing", async () => {
        let second: Promise<unknown> | undefined;
        control.provider.beforeAccept = async () => {
          second ??= confirmSend().catch((error: Error) => error);
          await second;
        };

        await confirmSend();

        expect(await second).toBeInstanceOf(Error);
        expect(control.provider.sends).toBe(1);
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
      });

      test("a stop after the claim: the same confirmation waits for the lease, then sends once", async () => {
        control.intercept.set("chatMessage.updateMany", never);
        confirmSend().catch(() => {});
        await waitForRows(1);
        control.intercept.clear();

        await expect(confirmSend()).rejects.toThrow("already being sent");
        later(3 * 60 * 1000);
        await confirmSend();

        expect(control.provider.sends).toBe(1);
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
      });

      test("a stop after the claim, then an edited text: the edited text is sent once", async () => {
        control.intercept.set("chatMessage.updateMany", never);
        confirmSend().catch(() => {});
        await waitForRows(1);
        control.intercept.clear();
        const [stopped] = await operations();

        later(3 * 60 * 1000);
        await confirmSend("Edited text");

        expect(control.provider.sends).toBe(1);
        expect(control.provider.lastHtml).toContain("Edited text");
        const [row] = await operations();
        expect(row).toMatchObject({ id: stopped.id, status: "SENT" });
        expect(row.payloadHash).not.toBe(stopped.payloadHash);
      });

      test("a stop after the mark is set, confirmed again at 3 minutes, sends once", async () => {
        control.createProvider = never;
        confirmSend().catch(() => {});
        await waitFor(
          async () => (await draft()).confirmationState === "processing",
        );
        control.createProvider = null;

        later(3 * 60 * 1000);
        await confirmSend();

        expect(control.provider.sends).toBe(1);
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
        expect((await draft()).confirmationState).toBe("confirmed");
      });

      test("a first attempt taken over and then failing leaves the second attempt's record", async () => {
        let failFirst: (error: Error) => void = () => {};
        control.createProvider = () =>
          new Promise((_, reject) => {
            failFirst = reject;
          });
        const first = confirmSend().catch((error: Error) => error);
        await waitFor(
          async () => (await draft()).confirmationState === "processing",
        );
        control.createProvider = null;

        later(3 * 60 * 1000);
        await confirmSend();
        const { SafeError } = await import("@/utils/error");
        failFirst(new SafeError("Reconnect your account"));

        expect(await first).toBeInstanceOf(Error);
        expect(control.provider.sends).toBe(1);
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
        expect((await draft()).confirmationState).toBe("confirmed");
      });

      test("a stop after the provider's yes is never sent again", async () => {
        control.provider.afterAccept = never;
        confirmSend().catch(() => {});
        await waitFor(() => control.provider.sends === 1);
        control.provider.afterAccept = null;

        later(60 * 1000);
        await expect(confirmSend()).rejects.toThrow("already being sent");
        later(3 * 60 * 1000);
        await expect(confirmSend()).rejects.toThrow("Check your Sent folder");
        later(10 * 60 * 1000);
        await expect(confirmSend()).rejects.toThrow("Check your Sent folder");

        expect(control.provider.sends).toBe(1);
        expect(await operations()).toMatchObject([{ status: "UNCERTAIN" }]);
      });

      test("a failed save of the chat message answers confirmed, and the next confirmation repairs it", async () => {
        control.intercept.set("chatMessage.updateMany", async (args, run) => {
          if (args.data.parts[0].output.confirmationState === "confirmed")
            throw new Error("database unavailable");
          return run();
        });

        await expect(confirmSend()).resolves.toMatchObject({
          confirmationState: "confirmed",
        });
        expect((await draft()).confirmationState).toBe("processing");

        control.intercept.clear();
        await confirmSend();

        expect(control.provider.sends).toBe(1);
        expect((await draft()).confirmationState).toBe("confirmed");
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
      });

      test("a mark that cannot be cleared keeps the record for a later confirmation, which sends once", async () => {
        const { SafeError } = await import("@/utils/error");
        control.provider.refuseNext = new SafeError("Sending is disabled");
        control.intercept.set("chatMessage.updateMany", async (args, run) => {
          if (args.data.parts[0].output.confirmationState === "pending")
            throw new Error("database unavailable");
          return run();
        });

        await expect(confirmSend()).rejects.toThrow("Failed to send email");
        expect(await operations()).toMatchObject([
          { status: "PROCESSING", result: { stage: "copy" } },
        ]);

        control.intercept.clear();
        later(3 * 60 * 1000);
        await confirmSend();

        expect(control.provider.sends).toBe(1);
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
      });
    });

    describe("forward route without an id", () => {
      test("two equal forwards at once send one mail", async () => {
        const responses = await Promise.all([forward({}), forward({})]);

        expect(control.provider.sends).toBe(1);
        expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await operations()).toMatchObject([{ status: "SENT" }]);
      });

      test("two equal forwards at once while an old record is replaced send one mail", async () => {
        await forward({});
        later(3 * 60 * 1000);

        const responses = await Promise.all([forward({}), forward({})]);

        expect(control.provider.sends).toBe(2);
        expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
        const rows = await operations();
        expect(rows.map((row) => row.status)).toEqual(["SENT", "SENT"]);
        expect(rows[0].clientMutationId).toBe(
          `${rows[1].clientMutationId}:${rows[0].id}`,
        );
      });

      test("a deliberate second forward after 2 minutes is sent and both records are kept", async () => {
        await forward({});
        later(2 * 60 * 1000 + 1000);
        const second = await forward({});

        expect(second.status).toBe(200);
        expect(control.provider.sends).toBe(2);
        expect((await operations()).map((row) => row.status)).toEqual([
          "SENT",
          "SENT",
        ]);
      });
    });

    async function waitForRows(count: number) {
      await waitFor(async () => (await operations()).length === count);
    }
  },
);

async function waitFor(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting");
}

function fakeProvider() {
  const provider = {
    name: "google" as const,
    sends: 0,
    lastHtml: "",
    refuseNext: null as Error | null,
    beforeAccept: null as null | (() => Promise<unknown>),
    afterAccept: null as null | (() => Promise<unknown>),
    getMessage: async () => ({
      id: "source-1",
      threadId: "thread-1",
      subject: "Notes",
      headers: { from: "sender@example.com", subject: "Notes" },
    }),
    getSentMessageIds: async () => ({ messages: [] }),
    async accept(html: string) {
      if (provider.refuseNext) {
        const error = provider.refuseNext;
        provider.refuseNext = null;
        throw error;
      }
      // Widens the window in which a second attempt could slip in.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await provider.beforeAccept?.();
      provider.sends += 1;
      provider.lastHtml = html;
      await provider.afterAccept?.();
    },
    async sendEmailWithHtml(email: { messageHtml: string }) {
      await provider.accept(email.messageHtml);
      return { messageId: `sent-${provider.sends}`, threadId: "thread-new" };
    },
    async forwardEmail(
      _message: unknown,
      options: { finishHtml?: (html: string) => Promise<string> },
    ) {
      const html = (await options.finishHtml?.("<p>fwd</p>")) ?? "";
      await provider.accept(html);
      return { messageId: `sent-${provider.sends}` };
    },
  };
  return provider;
}

async function seed(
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
  const chat = await prisma.chat.create({
    data: { emailAccountId: emailAccount.id },
  });
  await prisma.chatMessage.create({
    data: {
      id: "send-once-message",
      chatId: chat.id,
      role: "assistant",
      parts: [
        {
          type: "tool-sendEmail",
          toolCallId: "tool-1",
          state: "output-available",
          output: {
            success: true,
            actionType: "send_email",
            requiresConfirmation: true,
            confirmationState: "pending",
            emailAccountId: emailAccount.id,
            pendingAction: {
              to: "friend@example.com",
              subject: "Hello",
              messageHtml: "<p>Hi there</p>",
            },
          },
        },
      ],
    },
  });
  return { emailAccountId: emailAccount.id, chatId: chat.id };
}
