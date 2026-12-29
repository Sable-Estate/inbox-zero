import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { registerMailClient } from "@/utils/mcp/mail-client-ui";
import { sendEmailForMcp } from "@/utils/mcp/workflow-tools";
import { holdAiSend } from "@/utils/mcp/send-confirmation";
import { createEmailProvider } from "@/utils/email/provider";
import {
  getMailClientResourceUri,
  mailClientSupportsTwoCallSend,
} from "@/utils/mcp/mail-client-bundle";
import { redis } from "@/utils/redis";
import { env } from "@/env";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/mail", () => ({ ensureEmailSendingEnabled: vi.fn() }));
vi.mock("@/utils/email/provider");
vi.mock("@/utils/upstash", () => ({ publishToQstashAt: vi.fn() }));
vi.mock("@/utils/mcp/mail-client-bundle", () => ({
  getMailClientResourceUri: vi.fn(),
  mailClientSupportsTwoCallSend: vi.fn(),
  readMailClientHtml: vi.fn(),
}));
vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return {
    env: {
      ...actual.env,
      NEXT_PUBLIC_EMAIL_SEND_ENABLED: true,
      NEXT_PUBLIC_MAIL_APP_ENABLED: true,
      MCP_MAILBOX_TOOLS_ENABLED: true,
    },
  };
});

const logger = {
  with: () => logger,
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as never;
const emailAccountRow = {
  id: "acc1",
  email: "me@example.com",
  name: null,
  account: { provider: "google" },
};
const mailId = "7f1c2a9e-3b4d-4c5e-8f6a-1b2c3d4e5f70";

type Handler = (args: Record<string, unknown>) => Promise<{
  structuredContent: Record<string, unknown>;
}>;

function installScreen(scopes = ["mcp:read", "mcp:write", "mcp:send"]) {
  const handlers = new Map<string, Handler>();
  registerMailClient(
    {
      registerResource: vi.fn(),
      registerTool: (name: string, _config: unknown, handler: Handler) =>
        handlers.set(name, handler),
    } as never,
    { userId: "u1", scopes },
    logger,
  );
  return handlers;
}

// What the installed screen does on one press of Send: both calls, no question between them.
async function pressSend(handlers: Map<string, Handler>) {
  const send = handlers.get("send_mail")!;
  const content = {
    emailAccountId: "acc1",
    to: "alice@example.com",
    subject: "Hi",
    body: "Hello",
    mutationId: mailId,
  };
  const preview = (await send(content)).structuredContent;
  expect(preview.sent).toBe(false);
  return (await send({ ...content, confirmationId: preview.confirmationId }))
    .structuredContent;
}

beforeEach(() => {
  vi.clearAllMocks();
  const memory = redis as unknown as { store: Map<string, unknown> };
  memory.store.clear();
  vi.mocked(getMailClientResourceUri).mockReturnValue("ui://mail/test.html");
  vi.mocked(mailClientSupportsTwoCallSend).mockReturnValue(true);
  prisma.emailAccount.findFirst.mockImplementation((async ({
    where,
  }: {
    where: { id?: string; userId: string };
  }) =>
    where.userId === "u1" && (!where.id || where.id === "acc1")
      ? emailAccountRow
      : null) as never);
  vi.mocked(createEmailProvider).mockResolvedValue({
    getMessage: vi.fn(),
    getDraftAttachments: async () => null,
    getSentMessages: async () => [],
  } as never);
  prisma.scheduledEmail.findUnique.mockResolvedValue(null);
  prisma.scheduledEmail.create.mockImplementation((async ({
    data,
  }: {
    data: Record<string, unknown>;
  }) => ({
    id: "row-1",
    createdAt: new Date(),
    error: null,
    status: "PENDING",
    ...data,
  })) as never);
});

describe("mail screen", () => {
  it("one press of Send makes both calls and sends once", async () => {
    const result = await pressSend(installScreen());
    expect(result.sent).toBe(true);
    expect(result.status).toBe("held");
    expect(prisma.scheduledEmail.create).toHaveBeenCalledTimes(1);
  });

  it("lists send_mail only when the installed screen supports the two-call form", () => {
    expect(installScreen().has("send_mail")).toBe(true);
    vi.mocked(mailClientSupportsTwoCallSend).mockReturnValue(false);
    expect(installScreen().has("send_mail")).toBe(false);
    vi.mocked(getMailClientResourceUri).mockReturnValue(null);
    expect(installScreen().size).toBe(0);
    expect(env.NEXT_PUBLIC_MAIL_APP_ENABLED).toBe(true);
  });
});

describe("real holdEmailForUndo", () => {
  it("refuses a reused mutationId with other content", async () => {
    const hold = (subject: string) =>
      holdAiSend({
        emailAccountId: "acc1",
        provider: "google",
        mutationId: mailId,
        threadId: null,
        messageIds: [],
        logger,
        email: { to: "a@example.com", subject, messageHtml: "<p>x</p>" },
      });
    await hold("First");
    prisma.scheduledEmail.findUnique.mockResolvedValue(
      (await prisma.scheduledEmail.create.mock.results[0]!.value) as never,
    );
    await expect(hold("Second")).rejects.toThrow("different email");
    expect(prisma.scheduledEmail.create).toHaveBeenCalledTimes(1);
  });
});

describe("real account resolver", () => {
  it("refuses person B using person A's mailbox id before any provider is made", async () => {
    await expect(
      sendEmailForMcp({
        userId: "u2",
        emailAccountId: "acc1",
        to: "alice@example.com",
        subject: "Hi",
        body: "Hello",
        logger,
      } as never),
    ).rejects.toThrow("Email account not found");
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(prisma.scheduledEmail.create).not.toHaveBeenCalled();
  });
});
