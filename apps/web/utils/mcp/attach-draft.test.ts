import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import {
  attachToDraftForMcp,
  openUrlPartSource,
} from "@/utils/mcp/attach-draft";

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

/** A body that is generated chunk by chunk, so a "100 MB" test never allocates 100 MB up front. */
function generatedStream(size: number, headers: Record<string, string> = {}) {
  const chunkSize = 64 * 1024;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= size) {
        controller.close();
        return;
      }
      const next = Math.min(chunkSize, size - sent);
      sent += next;
      controller.enqueue(new Uint8Array(next));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-length": String(size), ...headers },
  });
}

async function drain(source: { read(): Promise<Uint8Array | null> }) {
  let total = 0;
  for (;;) {
    const chunk = await source.read();
    if (chunk === null) break;
    total += chunk.byteLength;
  }
  return total;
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

describe("openUrlPartSource", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the declared size back out in order, part by part", async () => {
    safePublicFetch.mockResolvedValue(
      generatedStream(1024, { "content-type": "application/pdf" }),
    );
    const source = await openUrlPartSource(
      "https://files.example.com/x",
      10 * 1024 * 1024,
    );
    expect(source.size).toBe(1024);
    expect(source.mimeType).toBe("application/pdf");
    expect(await drain(source)).toBe(1024);
  });

  it("refuses a link that does not declare a size", async () => {
    safePublicFetch.mockResolvedValue(
      new Response(new ReadableStream(), { status: 200 }),
    );
    await expect(
      openUrlPartSource("https://files.example.com/x", 1024),
    ).rejects.toThrow("did not declare a file size");
  });

  it("refuses a link whose declared size is over the limit, before reading it", async () => {
    safePublicFetch.mockResolvedValue(generatedStream(2000));
    await expect(
      openUrlPartSource("https://files.example.com/x", 1000),
    ).rejects.toThrow("smaller");
  });

  it("stops and refuses once the body sends more than it declared", async () => {
    // Declares 10 bytes but the stream actually sends more.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(20));
        controller.close();
      },
    });
    safePublicFetch.mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "content-length": "10" },
      }),
    );
    const source = await openUrlPartSource("https://files.example.com/x", 10);
    await expect(drain(source)).rejects.toThrow(/smaller/);
  });

  it("gives two different files the same identity only when the link and size match", async () => {
    safePublicFetch.mockResolvedValue(generatedStream(500));
    const a = await openUrlPartSource("https://files.example.com/a", 10_000);
    safePublicFetch.mockResolvedValue(generatedStream(500));
    const aAgain = await openUrlPartSource(
      "https://files.example.com/a",
      10_000,
    );
    safePublicFetch.mockResolvedValue(generatedStream(500));
    const b = await openUrlPartSource("https://files.example.com/b", 10_000);
    expect(a.contentHash).toBe(aAgain.contentHash);
    expect(a.contentHash).not.toBe(b.contentHash);
  });

  it("downloads a 100 MB link without ever holding it whole in memory", async () => {
    safePublicFetch.mockResolvedValue(generatedStream(100 * 1024 * 1024));
    if (global.gc) global.gc();
    const before = process.memoryUsage().heapUsed;

    const source = await openUrlPartSource(
      "https://files.example.com/big",
      100 * 1024 * 1024,
    );
    expect(await drain(source)).toBe(100 * 1024 * 1024);

    if (global.gc) global.gc();
    const grewByMb = (process.memoryUsage().heapUsed - before) / (1024 * 1024);
    expect(grewByMb).toBeLessThan(40);
  });
});
