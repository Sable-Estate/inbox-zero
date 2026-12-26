import type { gmail_v1 } from "@googleapis/gmail";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { createMemoryChatReadPrisma } from "@/__tests__/helpers/memory-chat-read-prisma";
import { ChatReadProvider } from "@/generated/prisma/enums";
import { GmailProvider } from "@/utils/email/google";
import { OutlookProvider } from "@/utils/email/microsoft";
import type { OutlookClient } from "@/utils/outlook/client";

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma", () => ({
  get default() {
    return prismaMock.current;
  },
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));
vi.mock("@/utils/mcp/account-selection", () => ({
  listMcpEmailAccounts: vi.fn(),
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: vi.fn(() => true),
}));
vi.mock("@/utils/outlook/oauth", () => ({
  isMicrosoftEmulationEnabled: vi.fn(() => true),
}));

import { createEmailProvider } from "@/utils/email/provider";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import {
  upsertChatConversations,
  upsertChatMessages,
  upsertChatReadConnection,
} from "@/utils/messaging/chat-read/store";
import { searchEverything } from "./search-everything";

const logger = createTestLogger();

const gmailAccount = {
  id: "acc_gmail",
  email: "work@gmail.example",
  name: "Work Gmail",
  provider: "google",
};

const outlookAccount = {
  id: "acc_outlook",
  email: "home@outlook.example",
  name: "Home Outlook",
  provider: "microsoft",
};

type FixtureFile = {
  id: string;
  fileId: string;
  emailAccountId: string;
  userId: string;
  name: string;
  source: string;
  mimeType: string;
  folderPath: string;
  sizeBytes: bigint;
  providerModifiedAt: Date;
  webUrl: string;
  sourceMessageId: string | null;
  deletedAt: Date | null;
};

describe("searchEverything date bounds across mail, chats, and files", () => {
  let gmailQueries: string[];
  let outlookQueries: string[];

  beforeEach(async () => {
    vi.clearAllMocks();
    gmailQueries = [];
    outlookQueries = [];

    const chatPrisma = createMemoryChatReadPrisma();
    const storedFiles: FixtureFile[] = [
      {
        id: "file-prev-day",
        fileId: "file-prev-day",
        emailAccountId: gmailAccount.id,
        userId: "user_1",
        name: "Lease-prev.pdf",
        source: "google",
        mimeType: "application/pdf",
        folderPath: "/Contracts",
        sizeBytes: BigInt(100),
        providerModifiedAt: new Date("2026-03-14T23:59:59.000Z"),
        webUrl: "https://drive.google.com/file/d/file-prev-day/view",
        sourceMessageId: null,
        deletedAt: null,
      },
      {
        id: "file-on-to-day",
        fileId: "file-on-to-day",
        emailAccountId: gmailAccount.id,
        userId: "user_1",
        name: "Lease-on-day.pdf",
        source: "google",
        mimeType: "application/pdf",
        folderPath: "/Contracts",
        sizeBytes: BigInt(100),
        providerModifiedAt: new Date("2026-03-15T15:00:00.000Z"),
        webUrl: "https://drive.google.com/file/d/file-on-to-day/view",
        sourceMessageId: null,
        deletedAt: null,
      },
      {
        id: "file-next-midnight",
        fileId: "file-next-midnight",
        emailAccountId: gmailAccount.id,
        userId: "user_1",
        name: "Lease-next.pdf",
        source: "google",
        mimeType: "application/pdf",
        folderPath: "/Contracts",
        sizeBytes: BigInt(100),
        providerModifiedAt: new Date("2026-03-16T00:00:00.000Z"),
        webUrl: "https://drive.google.com/file/d/file-next-midnight/view",
        sourceMessageId: null,
        deletedAt: null,
      },
    ];

    prismaMock.current = {
      ...chatPrisma,
      chatReadConnection: {
        ...chatPrisma.chatReadConnection,
        findMany: async (args?: {
          where?: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          const emailAccount = args?.where?.emailAccount as
            | { userId?: string }
            | undefined;
          if (emailAccount?.userId) {
            const userAccountIds =
              emailAccount.userId === "user_1"
                ? [gmailAccount.id, outlookAccount.id]
                : [];
            return chatPrisma.chatReadConnection.findMany({
              ...args,
              where: { emailAccountId: { in: userAccountIds } },
            });
          }
          return chatPrisma.chatReadConnection.findMany(args);
        },
      },
      orgTeamMember: { findMany: vi.fn(async () => []) },
      storageFile: {
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: {
              deletedAt?: null;
              emailAccount?: { userId?: string; id?: string };
              AND?: Array<{
                providerModifiedAt?: { gte?: Date; lte?: Date };
              }>;
            };
          }) =>
            storedFiles.filter((file) => {
              if (where?.deletedAt === null && file.deletedAt !== null) {
                return false;
              }
              if (
                where?.emailAccount?.userId &&
                file.userId !== where.emailAccount.userId
              ) {
                return false;
              }
              for (const clause of where?.AND ?? []) {
                if (
                  clause.providerModifiedAt?.gte &&
                  file.providerModifiedAt < clause.providerModifiedAt.gte
                ) {
                  return false;
                }
                if (
                  clause.providerModifiedAt?.lte &&
                  file.providerModifiedAt > clause.providerModifiedAt.lte
                ) {
                  return false;
                }
              }
              return true;
            }),
        ),
      },
    };

    const { id: connectionId } = await upsertChatReadConnection({
      emailAccountId: gmailAccount.id,
      provider: ChatReadProvider.SLACK,
      workspaceId: "W1",
      workspaceName: "Acme",
      providerUserId: "U1",
      accessToken: "token",
      refreshToken: null,
      expiresAt: null,
      scopes: "channels:history",
      logger: createTestLogger(),
    });
    const [conversationId] = await upsertChatConversations(connectionId, [
      {
        providerConversationId: "C1",
        name: "#leases",
        kind: "CHANNEL",
        participantIds: ["U1"],
      },
    ]);
    await upsertChatMessages({
      connectionId,
      conversationId,
      messages: [
        {
          providerMessageId: "ts-prev",
          senderId: "U1",
          senderName: "Alice",
          sentAt: new Date("2026-03-14T23:59:59.000Z"),
          text: "Previous day chat",
          permalink: null,
          threadId: null,
        },
        {
          providerMessageId: "ts-on-day",
          senderId: "U1",
          senderName: "Alice",
          sentAt: new Date("2026-03-15T15:00:00.000Z"),
          text: "Afternoon chat on to day",
          permalink: null,
          threadId: null,
        },
        {
          providerMessageId: "ts-next-midnight",
          senderId: "U1",
          senderName: "Alice",
          sentAt: new Date("2026-03-16T00:00:00.000Z"),
          text: "Midnight next day chat",
          permalink: null,
          threadId: null,
        },
      ],
    });

    const gmailFixtureMessages = [
      {
        id: "gmail-prev-day",
        threadId: "gmail-t-prev",
        internalDate: String(Date.parse("2026-03-14T23:59:59.000Z")),
        date: "2026-03-14T23:59:59.000Z",
        subject: "Previous day Gmail",
      },
      {
        id: "gmail-on-to-day",
        threadId: "gmail-t-day",
        internalDate: String(Date.parse("2026-03-15T15:00:00.000Z")),
        date: "2026-03-15T15:00:00.000Z",
        subject: "Afternoon Gmail",
      },
      {
        id: "gmail-next-midnight",
        threadId: "gmail-t-next",
        internalDate: String(Date.parse("2026-03-16T00:00:00.000Z")),
        date: "2026-03-16T00:00:00.000Z",
        subject: "Next midnight Gmail",
      },
    ];

    const gmailClient = {
      context: { _options: {} },
      users: {
        messages: {
          list: vi.fn(async ({ q }: { q?: string }) => {
            gmailQueries.push(q ?? "");
            const afterMatch = q?.match(/after:(\d+)/);
            const beforeMatch = q?.match(/before:(\d+)/);
            const afterSec = afterMatch ? Number(afterMatch[1]) : undefined;
            const beforeSec = beforeMatch ? Number(beforeMatch[1]) : undefined;
            const matched = gmailFixtureMessages.filter((message) => {
              const sec = Math.floor(Date.parse(message.date) / 1000);
              if (afterSec !== undefined && sec < afterSec) return false;
              if (beforeSec !== undefined && sec >= beforeSec) return false;
              return true;
            });
            return {
              data: {
                messages: matched.map((m) => ({
                  id: m.id,
                  threadId: m.threadId,
                })),
              },
            };
          }),
          get: vi.fn(async ({ id }: { id: string }) => {
            const msg = gmailFixtureMessages.find((m) => m.id === id)!;
            return {
              data: {
                id: msg.id,
                threadId: msg.threadId,
                snippet: msg.subject,
                internalDate: msg.internalDate,
                labelIds: ["INBOX"],
                payload: {
                  headers: [
                    { name: "From", value: "alice@example.com" },
                    { name: "To", value: gmailAccount.email },
                    { name: "Subject", value: msg.subject },
                    { name: "Date", value: msg.date },
                    { name: "Message-ID", value: `<${msg.id}@example.com>` },
                  ],
                },
              },
            };
          }),
        },
      },
    } as unknown as gmail_v1.Gmail;

    const gmailProvider = new GmailProvider(
      gmailClient,
      logger,
      gmailAccount.id,
    );

    const outlookFixtureMessages = [
      {
        id: "outlook-prev-day",
        conversationId: "outlook-c-prev",
        subject: "Previous day Outlook",
        bodyPreview: "Previous day Outlook",
        receivedDateTime: "2026-03-14T23:59:59.000Z",
        internetMessageId: "<outlook-prev-day@example.com>",
        parentFolderId: "inbox-id",
        isDraft: false,
      },
      {
        id: "outlook-on-to-day",
        conversationId: "outlook-c-day",
        subject: "Afternoon Outlook",
        bodyPreview: "Afternoon Outlook",
        receivedDateTime: "2026-03-15T15:00:00.000Z",
        internetMessageId: "<outlook-on-to-day@example.com>",
        parentFolderId: "inbox-id",
        isDraft: false,
      },
      {
        id: "outlook-next-midnight",
        conversationId: "outlook-c-next",
        subject: "Next midnight Outlook",
        bodyPreview: "Next midnight Outlook",
        receivedDateTime: "2026-03-16T00:00:00.000Z",
        internetMessageId: "<outlook-next-midnight@example.com>",
        parentFolderId: "inbox-id",
        isDraft: false,
      },
    ];

    const outlookRequest = {
      select: vi.fn(),
      expand: vi.fn(),
      top: vi.fn(),
      search: vi.fn(),
      filter: vi.fn(),
      orderby: vi.fn(),
      options: vi.fn(),
      get: vi.fn(async () => ({ value: outlookFixtureMessages })),
    };
    outlookRequest.select.mockReturnValue(outlookRequest);
    outlookRequest.expand.mockReturnValue(outlookRequest);
    outlookRequest.top.mockReturnValue(outlookRequest);
    outlookRequest.search.mockImplementation((encoded: string) => {
      outlookQueries.push(decodeURIComponent(encoded));
      return outlookRequest;
    });
    outlookRequest.filter.mockReturnValue(outlookRequest);
    outlookRequest.orderby.mockReturnValue(outlookRequest);
    outlookRequest.options.mockReturnValue(outlookRequest);

    const outlookClient = {
      getClient: () => ({ api: vi.fn().mockReturnValue(outlookRequest) }),
      getFolderIdCache: () => ({
        inbox: "inbox-id",
        sentitems: "sent-id",
        drafts: "drafts-id",
        archive: "archive-id",
        junkemail: "spam-id",
        deleteditems: "trash-id",
      }),
      setFolderIdCache: vi.fn(),
      getCategoryMapCache: () => new Map(),
      setCategoryMapCache: vi.fn(),
      getAccessToken: () => "test-token",
    } as unknown as OutlookClient;

    const outlookProvider = new OutlookProvider(outlookClient, logger);

    vi.mocked(listMcpEmailAccounts).mockResolvedValue([
      gmailAccount,
      outlookAccount,
    ]);
    vi.mocked(resolveMcpEmailAccount).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === gmailAccount.id ? gmailAccount : outlookAccount,
    );
    vi.mocked(createEmailProvider).mockImplementation(
      async ({ emailAccountId }) =>
        emailAccountId === gmailAccount.id ? gmailProvider : outlookProvider,
    );
  });

  it("finds a message at 15:00 UTC on the date-only `to` day in Gmail, Outlook, chats, and files, and excludes 00:00 the next day", async () => {
    const result = await searchEverything({
      userId: "user_1",
      from: "2026-03-15",
      to: "2026-03-15",
      logger,
    });

    const startEpoch = Date.parse("2026-03-15T00:00:00.000Z") / 1000;
    const nextDayEpoch = Date.parse("2026-03-16T00:00:00.000Z") / 1000;
    expect(gmailQueries).toEqual([
      `after:${startEpoch} before:${nextDayEpoch} -in:drafts -in:spam -in:trash`,
    ]);
    expect(outlookQueries).toEqual([
      JSON.stringify("received>=2026-03-15 AND received<2026-03-16"),
    ]);

    const emailIds = result.items
      .filter((item) => item.kind === "email")
      .map((item) => item.id);
    const chatSnippets = result.items
      .filter((item) => item.kind === "chat")
      .map((item) => item.snippet);
    const fileIds = result.items
      .filter((item) => item.kind === "file")
      .map((item) => item.id);

    expect(emailIds.sort()).toEqual(["gmail-on-to-day", "outlook-on-to-day"]);
    expect(chatSnippets).toEqual(["Afternoon chat on to day"]);
    expect(fileIds).toEqual(["file-on-to-day"]);
  });

  it("uses an explicit timestamp in `to` as given without extending to the end of the day", async () => {
    const result = await searchEverything({
      userId: "user_1",
      from: "2026-03-15T00:00:00.000Z",
      to: "2026-03-15T12:00:00.000Z",
      logger,
    });

    expect(result.items).toEqual([]);
  });
});
