import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { attachToDraftForMcp } from "@/utils/mcp/attach-draft";

const getDraft = vi.fn();
const getAttachment = vi.fn();
const addDraftAttachment = vi.fn();
const safePublicFetch = vi.fn();

vi.mock("@/utils/mail", () => ({ ensureEmailSendingEnabled: vi.fn() }));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "acc-1",
    provider: "google",
    email: "me@example.com",
  })),
}));
vi.mock("@/utils/redis/email-provider-rate-limit", async (importActual) => ({
  ...(await importActual<
    typeof import("@/utils/redis/email-provider-rate-limit")
  >()),
  isEmailProviderRateLimitRedisConfigured: () => false,
  getEmailProviderRateLimitStateFromRedis: async () => null,
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({
    getDraft,
    getAttachment,
    addDraftAttachment,
  })),
}));
vi.mock("@/utils/mcp/safe-fetch", () => ({
  safePublicFetch: (...args: unknown[]) => safePublicFetch(...args),
}));

const logger = { with: () => logger, info: vi.fn(), warn: vi.fn() } as never;
const MB = 1024 * 1024;
const LIMIT_MB = EMAIL_ATTACHMENT_LIMITS.maxFileBytes / MB;

function run(extra: Record<string, unknown>) {
  return attachToDraftForMcp({
    userId: "u1",
    draftId: "d1",
    logger,
    ...extra,
  });
}

function streamOf(size: number, headers: Record<string, string> = {}) {
  return new Response(new Uint8Array(size), { status: 200, headers });
}

describe("attachToDraftForMcp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDraft.mockResolvedValue({ id: "d1" });
    addDraftAttachment.mockImplementation(async (_id, a) => ({
      messageId: "d1",
      attachments: [{ filename: a.filename, size: a.size }],
      attachmentId: a.id,
    }));
  });

  it("attaches a file just under the limit from a link", async () => {
    safePublicFetch.mockResolvedValue(
      streamOf((LIMIT_MB - 1) * MB, {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="plan.pdf"',
      }),
    );
    const result = await run({ url: "https://files.example.com/x?dl=1" });
    expect(result.attached).toEqual({
      filename: "plan.pdf",
      size: (LIMIT_MB - 1) * MB,
    });
    expect(addDraftAttachment.mock.calls[0][1].mimeType).toBe(
      "application/pdf",
    );
  });

  it("refuses a link over the file limit without attaching", async () => {
    safePublicFetch.mockResolvedValue(
      streamOf((LIMIT_MB + 1) * MB, {
        "content-length": String((LIMIT_MB + 1) * MB),
      }),
    );
    await expect(run({ url: "https://files.example.com/x" })).rejects.toThrow(
      `${LIMIT_MB} MB or smaller`,
    );
    expect(addDraftAttachment).not.toHaveBeenCalled();
  });

  it("refuses a link whose body exceeds the file limit with no length header", async () => {
    safePublicFetch.mockResolvedValue(streamOf((LIMIT_MB + 1) * MB));
    await expect(run({ url: "https://files.example.com/x" })).rejects.toThrow(
      `${LIMIT_MB} MB or smaller`,
    );
  });

  it("attaches a file from an existing email", async () => {
    getAttachment.mockResolvedValue({
      data: Buffer.from("hello").toString("base64"),
      size: 5,
    });
    const result = await run({
      fromMessageId: "m1",
      attachmentId: "a1",
      filename: "hello.txt",
      mimeType: "text/plain",
    });
    expect(result.attached).toEqual({ filename: "hello.txt", size: 5 });
  });

  it("requires exactly one source", async () => {
    await expect(run({})).rejects.toThrow("exactly one source");
    await expect(
      run({
        url: "https://a.example.com/x",
        contentBase64: "aGk=",
        filename: "a",
      }),
    ).rejects.toThrow("exactly one source");
  });

  it("strips path parts and control characters from the name", async () => {
    await run({ contentBase64: "aGk=", filename: "../../etc/pass\nwd.txt" });
    expect(addDraftAttachment.mock.calls[0][1].filename).toBe("passwd.txt");
  });

  it("refuses a missing draft", async () => {
    getDraft.mockResolvedValue(null);
    await expect(
      run({ contentBase64: "aGk=", filename: "a.txt" }),
    ).rejects.toThrow("Draft not found");
  });
});
