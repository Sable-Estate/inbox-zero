import { buildReplyAllRecipients } from "@/utils/email/reply-all";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { createTestLogger } from "@/__tests__/helpers";
import type { ParsedMessage } from "@/utils/types";
import {
  createDraftForMcp,
  readThreadForMcp,
  searchInboxForMcp,
} from "./email-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/provider");
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));

const logger = createTestLogger();
const emailAccount = {
  id: "account_1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};

function message(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "message-1",
    threadId: "thread-1",
    snippet: "Can we meet Thursday?",
    historyId: "",
    inline: [],
    headers: {
      from: "contact@example.com",
      to: "owner@example.com",
      subject: "Question",
      date: "2026-02-18T00:00:00.000Z",
    },
    subject: "Question",
    date: "2026-02-18T00:00:00.000Z",
    textPlain: "Can we meet Thursday about the contract?",
    ...overrides,
  };
}

describe("MCP email tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
  });

  it("returns search metadata without message bodies", async () => {
    const searchMessages = vi.fn().mockResolvedValue({
      messages: [message({ textPlain: "SECRET BODY" })],
      nextPageToken: "page-2",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages,
    } as never);

    const result = await searchInboxForMcp({
      userId: "user_1",
      query: "from:contact@example.com",
      logger,
    });

    expect(searchMessages).toHaveBeenCalledWith({
      query: "from:contact@example.com",
      maxResults: 10,
      pageToken: undefined,
    });
    expect(result.hasMore).toBe(true);
    expect(result.messages[0]).toMatchObject({
      messageId: "message-1",
      threadId: "thread-1",
      snippet: "Can we meet Thursday?",
      from: "contact@example.com",
    });
    expect(JSON.stringify(result)).not.toContain("SECRET BODY");
  });

  it("reads the latest messages in a thread", async () => {
    const getThreadMessages = vi.fn().mockResolvedValue([
      message({ id: "old", textPlain: "older" }),
      message({
        id: "new",
        textPlain: "latest question",
        snippet: "latest question",
      }),
    ]);
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThreadMessages,
    } as never);

    const result = await readThreadForMcp({
      userId: "user_1",
      threadId: "thread-1",
      maxMessages: 1,
      logger,
    });

    expect(result.truncated).toBe(true);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.messageId).toBe("new");
    expect(result.messages[0]?.content).toContain("latest question");
  });

  it("creates a mailbox draft and does not send", async () => {
    const createDraft = vi.fn().mockResolvedValue({ id: "draft-1" });
    const sendEmail = vi.fn();
    vi.mocked(createEmailProvider).mockResolvedValue({
      createDraft,
      sendEmail,
    } as never);

    const result = await createDraftForMcp({
      userId: "user_1",
      to: "contact@example.com",
      subject: "Thursday",
      body: "See you then.",
      logger,
    });

    expect(createDraft).toHaveBeenCalledWith({
      to: "contact@example.com",
      subject: "Thursday",
      messageHtml: "<p>See you then.</p>",
    });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      draftId: "draft-1",
      sent: false,
    });
  });

  it("passes a body with a Markdown picture to the draft as written", async () => {
    const createDraft = vi.fn().mockResolvedValue({ id: "draft-1" });
    vi.mocked(createEmailProvider).mockResolvedValue({ createDraft } as never);
    const body = "See ![a](https://x.example/y.png) here.";

    await createDraftForMcp({
      userId: "user_1",
      to: "contact@example.com",
      subject: "Pictures",
      body,
      logger,
    });

    expect(createDraft).toHaveBeenCalledWith({
      to: "contact@example.com",
      subject: "Pictures",
      messageHtml: `<p>${body}</p>`,
    });
  });

  describe("reply and forward", () => {
    const original = message({
      headers: {
        from: "Sender <sender@example.com>",
        to: "Me <owner@example.com>, Bob <bob@example.com>",
        cc: "CAROL@example.com, Sender <SENDER@example.com>",
        "reply-to": "replies@example.com",
        subject: "Re: Question",
        date: "2026-02-18T00:00:00.000Z",
      },
      textHtml: "<p>Original <b>body</b></p><script>alert(1)</script>",
    });

    function setup(getMessage = vi.fn().mockResolvedValue(original)) {
      const createDraft = vi.fn().mockResolvedValue({ id: "draft-1" });
      vi.mocked(createEmailProvider).mockResolvedValue({
        getMessage,
        createDraft,
      } as never);
      return { createDraft, getMessage };
    }

    it("replies in the thread to Reply-To with one Re: and quoteSource", async () => {
      const { createDraft } = setup();
      await createDraftForMcp({
        userId: "user_1",
        replyToMessageId: "message-1",
        body: "Thanks, 1 < 2",
        logger,
      });
      const params = createDraft.mock.calls[0][0];
      expect(params).toMatchObject({
        to: "replies@example.com",
        subject: "Re: Question",
        replyToMessageId: "message-1",
        quoteSource: true,
      });
      // Only the new text is sent to the provider, escaped; the original's
      // markup is quoted by the provider, never mixed into it here.
      expect(params.messageHtml).toBe("<p>Thanks, 1 &lt; 2</p>");
      expect(params.messageHtml).not.toContain("alert(1)");
    });

    it("reply all addresses everyone once, without the user", async () => {
      const { createDraft } = setup();
      await createDraftForMcp({
        userId: "user_1",
        replyToMessageId: "message-1",
        replyAll: true,
        body: "ok",
        logger,
      });
      const params = createDraft.mock.calls[0][0];
      expect(params.to).toBe("replies@example.com");
      expect(params.cc).toBe(
        "CAROL@example.com, SENDER@example.com, bob@example.com",
      );
    });

    it("reply all gives the same lists as the mail screen", async () => {
      const headers = {
        from: "Sender <sender@example.com>",
        "reply-to": "r1@example.com, R2@example.com",
        to: "OWNER@example.com, Bob <bob@example.com>, bob@example.com",
        cc: "Owner <owner@example.com>, r1@example.com, dave@example.com",
        subject: "Q",
        date: "2026-02-18T00:00:00.000Z",
      };
      const { createDraft } = setup(
        vi.fn().mockResolvedValue(message({ headers })),
      );
      await createDraftForMcp({
        userId: "user_1",
        replyToMessageId: "message-1",
        replyAll: true,
        body: "ok",
        logger,
      });
      const params = createDraft.mock.calls[0][0];
      const expected = buildReplyAllRecipients(
        headers,
        undefined,
        "owner@example.com",
      );
      expect(params.to).toBe(expected.to);
      expect(params.cc).toBe(expected.cc.join(", "));
      expect(expected.cc).toEqual(["dave@example.com", "bob@example.com"]);
    });

    it("forwards with Fwd:, the given recipient and forwardedMessageId", async () => {
      const { createDraft } = setup();
      await createDraftForMcp({
        userId: "user_1",
        forwardMessageId: "message-1",
        to: "dest@example.com",
        body: "FYI",
        logger,
      });
      expect(createDraft.mock.calls[0][0]).toMatchObject({
        to: "dest@example.com",
        subject: "Fwd: Re: Question",
        forwardedMessageId: "message-1",
        quoteSource: true,
      });
    });

    it("refuses a message of another account, and bad combinations", async () => {
      const { createDraft } = setup(
        vi.fn().mockRejectedValue(new Error("Message not found")),
      );
      await expect(
        createDraftForMcp({
          userId: "user_1",
          replyToMessageId: "someone-elses",
          body: "x",
          logger,
        }),
      ).rejects.toThrow("not found");
      await expect(
        createDraftForMcp({
          userId: "user_1",
          forwardMessageId: "m",
          replyToMessageId: "m",
          body: "x",
          logger,
        }),
      ).rejects.toThrow("not both");
      await expect(
        createDraftForMcp({ userId: "user_1", body: "x", logger }),
      ).rejects.toThrow("needs to and subject");
      expect(createDraft).not.toHaveBeenCalled();
    });
  });
});
