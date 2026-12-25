import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import {
  createMcpEmailProvider,
  MailboxBusyError,
} from "@/utils/mcp/mailbox-budget";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/redis", () => ({
  redis: {
    eval: (script: string, keys: string[], args: string[]) =>
      command("EVAL", script, String(keys.length), ...keys, ...args),
    get: (key: string) => command("GET", key),
    del: (key: string) => command("DEL", key),
  },
}));

const { providerStub } = vi.hoisted(() => ({
  providerStub: {
    name: "google" as "google" | "microsoft",
    getAccessToken: () => "access-token",
    searchMessages: vi.fn().mockResolvedValue({ messages: [] }),
    getThreadMessages: vi.fn().mockResolvedValue([]),
    getThreadsWithQuery: vi.fn().mockResolvedValue({ threads: [] }),
  },
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async ({ provider }: { provider: string }) => {
    providerStub.name = provider === "microsoft" ? "microsoft" : "google";
    return providerStub;
  }),
}));

const execute = promisify(execFile);
const container = `mcp-mailbox-budget-test-${randomUUID()}`;
const bucketKey = "mcp-mailbox-budget:google:account-1";
let created = false;

async function createProvider(emailAccountId = "account-1") {
  return createMcpEmailProvider({
    emailAccountId,
    provider: "google",
    logger: createTestLogger(),
  });
}

describe.skipIf(!process.env.RUN_INTEGRATION_TESTS)(
  "MCP mailbox budget against disposable Redis",
  { timeout: 30_000 },
  () => {
    beforeAll(async () => {
      await execute("docker", [
        "run",
        "--detach",
        "--rm",
        "--name",
        container,
        "redis:7",
        "redis-server",
        "--save",
        "",
        "--appendonly",
        "no",
      ]);
      created = true;
      await vi.waitFor(async () => expect(await command("PING")).toBe("PONG"));
    });
    beforeEach(async () => {
      await command("FLUSHDB");
      vi.clearAllMocks();
      providerStub.searchMessages.mockResolvedValue({ messages: [] });
      providerStub.getThreadsWithQuery.mockResolvedValue({ threads: [] });
    });
    afterAll(async () => {
      if (created) await execute("docker", ["rm", "--force", container]);
    });

    it("debits a metadata search of 20 once, before the first request", async () => {
      const provider = await createProvider();
      providerStub.searchMessages.mockImplementation(async () => {
        expect(await command("HGET", bucketKey, "tokens")).toBe("3595");
        return { messages: [] };
      });

      await provider.searchMessages({
        query: "question",
        maxResults: 20,
        format: "metadata",
      });

      expect(await command("HGET", bucketKey, "tokens")).toBe("3595");
      expect(providerStub.searchMessages).toHaveBeenCalledTimes(1);
    });

    it("waits for a full bucket for an oversized call, then admits it", async () => {
      const now = await redisTime();
      await command("HSET", bucketKey, "tokens", "0", "at", String(now));
      const provider = await createProvider();

      // 5 + 50 x 120 = 6005 units, more than the 4000-unit bucket.
      const error = await provider
        .getThreadsWithQuery({ maxResults: 50 })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MailboxBusyError);
      expect((error as MailboxBusyError).retryAfterSeconds).toBe(60);
      expect(await command("HGET", bucketKey, "tokens")).toBe("0");
      expect(providerStub.getThreadsWithQuery).not.toHaveBeenCalled();

      await command("HSET", bucketKey, "tokens", "4000", "at", String(now));
      await expect(
        provider.getThreadsWithQuery({ maxResults: 50 }),
      ).resolves.toEqual({ threads: [] });
    });

    it("refills from Redis time", async () => {
      const now = await redisTime();
      await command(
        "HSET",
        bucketKey,
        "tokens",
        "0",
        "at",
        String(now - 60_000),
      );
      const provider = await createProvider();

      await expect(
        provider.searchMessages({
          query: "question",
          maxResults: 20,
          format: "metadata",
        }),
      ).resolves.toEqual({ messages: [] });
      expect(await command("HGET", bucketKey, "tokens")).toBe("3595");
    });

    it("shares one bucket between two AI apps of the same mailbox", async () => {
      const now = await redisTime();
      await command("HSET", bucketKey, "tokens", "405", "at", String(now));
      const first = await createProvider();
      const second = await createProvider();

      await expect(
        first.searchMessages({
          query: "question",
          maxResults: 20,
          format: "metadata",
        }),
      ).resolves.toEqual({ messages: [] });
      await expect(
        second.searchMessages({
          query: "question",
          maxResults: 20,
          format: "metadata",
        }),
      ).rejects.toBeInstanceOf(MailboxBusyError);
    });

    it("leaves another mailbox untouched when one runs out", async () => {
      const now = await redisTime();
      await command("HSET", bucketKey, "tokens", "0", "at", String(now));
      const drained = await createProvider("account-1");
      const other = await createProvider("account-2");

      await expect(
        drained.searchMessages({
          query: "question",
          maxResults: 20,
          format: "metadata",
        }),
      ).rejects.toBeInstanceOf(MailboxBusyError);
      await expect(
        other.searchMessages({
          query: "question",
          maxResults: 20,
          format: "metadata",
        }),
      ).resolves.toEqual({ messages: [] });
    });
  },
);

async function command(...args: string[]): Promise<unknown> {
  const { stdout } = await execute("docker", [
    "exec",
    container,
    "redis-cli",
    "--json",
    ...args,
  ]);
  return JSON.parse(stdout);
}
async function redisTime() {
  const time = (await command("TIME")) as [string, string];
  return Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
}
