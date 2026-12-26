import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { createTestLogger, getMockMessage } from "@/__tests__/helpers";
import { searchChatMessages } from "@/utils/messaging/chat-read/store";
import {
  listDraftsForMcp,
  listThreadsForMcp,
  readThreadForMcp,
  searchInboxForMcp,
} from "@/utils/mcp/email-tools";
import { browseMailForMcp, readMailForMcp } from "@/utils/mcp/mail-client";
import { readContent } from "@/utils/mcp/read-attachment";
import { searchChatsForMcp } from "@/utils/mcp/chat-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/provider");
vi.mock("@/utils/redis/email-provider-rate-limit", async (importActual) => ({
  ...(await importActual<
    typeof import("@/utils/redis/email-provider-rate-limit")
  >()),
  isEmailProviderRateLimitRedisConfigured: () => false,
  getEmailProviderRateLimitStateFromRedis: async () => null,
}));
vi.mock("@/utils/mcp/account-selection");
vi.mock("@/utils/messaging/chat-read/store", () => ({
  searchChatMessages: vi.fn(),
}));

const SECRET = "SECRETWORDS";
const logger = createTestLogger();
const account = {
  id: "account_1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};

function tags(text: string) {
  return [...text]
    .map((char) => String.fromCodePoint(0xe_00_00 + char.charCodeAt(0)))
    .join("");
}

function expectClean(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(SECRET);
  expect(text).not.toMatch(/[\u{E0000}-\u{E007F}]/u);
}

const hiddenHtml = `<div style="display:none">${SECRET} </div><p style="color:#ffffff">${SECRET}</p><p>Visible words</p><!-- ${SECRET} -->`;

function mail(overrides: Parameters<typeof getMockMessage>[0] = {}) {
  return getMockMessage({
    id: "message-1",
    threadId: "thread-1",
    subject: `Quarterly${tags(SECRET)} plan`,
    snippet: `${SECRET} Visible words`,
    textHtml: hiddenHtml,
    from: `Alex${tags(SECRET)} <alex@example.com>`,
    to: "owner@example.com",
    ...overrides,
  });
}

describe("connector tools hand over the text a reader sees", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(account);
  });

  it("search results: subject, sender and preview", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages: vi.fn().mockResolvedValue({ messages: [mail()] }),
    } as never);

    const result = await searchInboxForMcp({
      userId: "user_1",
      query: "plan",
      logger,
    });

    expectClean(result);
    expect(result.messages[0].snippet).toBe("Visible words");
    expect(result.messages[0].subject).toBe("Quarterly plan");
  });

  it("thread list: subject, sender and preview", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThreadsWithQuery: vi.fn().mockResolvedValue({
        threads: [{ id: "thread-1", messages: [mail()] }],
      }),
    } as never);

    const result = await listThreadsForMcp({
      userId: "user_1",
      folder: "inbox",
      logger,
    });

    expectClean(result);
    expect(result.threads[0].snippet).toBe("Visible words");
  });

  it("thread read: body, headers and file names", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThreadMessages: vi.fn().mockResolvedValue([
        mail({
          attachments: [
            {
              attachmentId: "a1",
              filename: `plan${tags(SECRET)}.pdf`,
              mimeType: "application/pdf",
              size: 10,
              headers: {},
            },
          ],
        }),
      ]),
    } as never);

    const result = await readThreadForMcp({
      userId: "user_1",
      threadId: "thread-1",
      logger,
    });

    expectClean(result);
    expect(result.messages[0].content).toContain("Visible words");
    expect(result.messages[0].attachments[0].filename).toBe("plan.pdf");
  });

  it("drafts: recipients, subject and preview", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getDrafts: vi.fn().mockResolvedValue([mail()]),
      getDraftReferenceForMessage: vi.fn().mockResolvedValue({ id: "d1" }),
    } as never);

    const result = await listDraftsForMcp({ userId: "user_1", logger });

    expectClean(result);
  });

  it("mail screen tools: body and preview are clean, html is the original", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThread: vi.fn().mockResolvedValue({ messages: [mail()] }),
    } as never);

    const result = await readMailForMcp(
      "user",
      { emailAccountId: account.id, threadId: "thread-1" },
      logger,
    );
    const { html, ...rest } = result.messages[0];

    expect(html).toBe(hiddenHtml);
    expectClean(rest);
    expect(rest.body).toContain("Visible words");
    expect(rest.snippet).toBe("Visible words");
  });

  it("mail screen list: preview and subject are clean", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getLabels: vi.fn().mockResolvedValue([]),
      getFolderCounts: vi.fn().mockResolvedValue([]),
      getThreadsWithQuery: vi.fn().mockResolvedValue({
        threads: [
          {
            id: "thread-1",
            messages: [mail({ snippet: `${tags(SECRET)}Hi` })],
          },
        ],
      }),
    } as never);

    const result = await browseMailForMcp(
      "user",
      { emailAccountId: account.id, folder: "inbox" },
      logger,
    );

    expectClean(result.threads);
    expect(result.threads[0].messages[0].snippet).toBe("Hi");
  });

  it("attachment text and archive paths", async () => {
    const result = await readContent({
      content: Buffer.from(`Invoice total${tags(SECRET)}\u200B 40`),
      filename: "invoice.txt",
      mimeType: "text/plain",
      maxChars: 1000,
      depth: 0,
      logger,
    });

    expect(result.text).toBe("Invoice total 40");
  });

  it("a web page attachment is read as the text a reader sees", async () => {
    const result = await readContent({
      content: Buffer.from(
        `<p>Invoice</p><div style="display:none">${SECRET}</div>`,
      ),
      filename: "invoice.html",
      mimeType: "text/html",
      maxChars: 1000,
      depth: 0,
      logger,
    });

    expect(result.text).toContain("Invoice");
    expect(result.text).not.toContain(SECRET);
  });

  it.each([
    [
      "a mime type with a charset",
      "page.bin",
      "text/html; charset=utf-8",
      "utf8",
    ],
    ["utf-16 text", "page.html", "text/html", "utf16le"],
  ])("a web page attachment with %s is cleaned", async (_name, filename, mimeType, encoding) => {
    const html = `<p>Invoice</p><div hidden>${SECRET}</div>`;
    const bytes =
      encoding === "utf16le"
        ? Buffer.concat([
            Buffer.from([0xff, 0xfe]),
            Buffer.from(html, "utf16le"),
          ])
        : Buffer.from(html);

    const result = await readContent({
      content: bytes,
      filename,
      mimeType,
      maxChars: 1000,
      depth: 0,
      logger,
    });

    expect(result.text).toContain("Invoice");
    expect(result.text).not.toContain(SECRET);
  });

  it("chat messages: text, sender and conversation", async () => {
    vi.mocked(searchChatMessages).mockResolvedValue([
      {
        id: "c1",
        provider: "SLACK",
        conversationId: "conv",
        conversationName: `general${tags(SECRET)}`,
        senderName: `Sam${tags(SECRET)}`,
        senderId: "u1",
        sentAt: new Date("2026-02-18T00:00:00.000Z"),
        text: `Lunch at noon${tags(SECRET)}`,
        permalink: null,
        threadId: null,
      },
    ] as never);

    const result = await searchChatsForMcp({ userId: "user_1" });

    expectClean(result);
    expect(result.messages).toMatchObject([
      { text: "Lunch at noon", senderName: "Sam" },
    ]);
  });
});
