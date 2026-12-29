import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import { getSummary, saveSummary } from "./summary";

const NINETY_DAYS_SECONDS = 60 * 60 * 24 * 90;

const { store, mockRedisGet, mockRedisSet } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const mockRedisGet = vi.fn(async (key: string) => store.get(key) ?? null);
  const mockRedisSet = vi.fn(
    async (key: string, value: string, _options?: { ex?: number }) => {
      store.set(key, value);
      return "OK";
    },
  );
  return { store, mockRedisGet, mockRedisSet };
});

vi.mock("@/utils/redis", () => ({
  redis: {
    get: mockRedisGet,
    set: mockRedisSet,
  },
}));

describe("summary cache", () => {
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("saves and reads a summary under the same hashed account-scoped key with 90-day TTL", async () => {
    const emailText = "Confidential Q4 hiring plan and salary bands";
    const expectedHash = createHash("sha256").update(emailText).digest("hex");
    const expectedKey = `summary:acct-1:${expectedHash}`;

    await saveSummary({
      emailAccountId: "acct-1",
      text: emailText,
      summary: "Q4 hiring plan review",
    });

    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith(
      expectedKey,
      "Q4 hiring plan review",
      { ex: NINETY_DAYS_SECONDS },
    );

    const [savedKey] = Array.from(store.keys());
    expect(savedKey).toBe(expectedKey);
    expect(savedKey).not.toContain(emailText);
    expect(savedKey).not.toContain("Confidential");

    const cached = await getSummary({
      emailAccountId: "acct-1",
      text: emailText,
    });

    expect(cached).toBe("Q4 hiring plan review");
    expect(redis.get).toHaveBeenCalledWith(expectedKey);
  });

  it("uses different keys for two accounts with the same email text", async () => {
    const emailText = "Board deck attached for Monday morning";

    await saveSummary({
      emailAccountId: "acct-1",
      text: emailText,
      summary: "Account 1 summary",
    });

    expect(
      await getSummary({ emailAccountId: "acct-2", text: emailText }),
    ).toBeNull();

    await saveSummary({
      emailAccountId: "acct-2",
      text: emailText,
      summary: "Account 2 summary",
    });

    expect(store.size).toBe(2);
    const [key1, key2] = Array.from(store.keys());
    expect(key1).not.toBe(key2);
    expect(key1).not.toContain(emailText);
    expect(key2).not.toContain(emailText);

    expect(
      await getSummary({ emailAccountId: "acct-1", text: emailText }),
    ).toBe("Account 1 summary");
    expect(
      await getSummary({ emailAccountId: "acct-2", text: emailText }),
    ).toBe("Account 2 summary");
  });

  it("does not save empty or whitespace-only summaries or empty email text", async () => {
    await saveSummary({
      emailAccountId: "acct-1",
      text: "Status update",
      summary: "",
    });
    await saveSummary({
      emailAccountId: "acct-1",
      text: "Status update",
      summary: "   \n\t  ",
    });
    await saveSummary({
      emailAccountId: "acct-1",
      text: "   ",
      summary: "Summary",
    });

    expect(redis.set).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("returns null and logs only the failure and error name when Redis read fails", async () => {
    const emailText = "Private contract terms for Acme Corp";
    const expectedHash = createHash("sha256").update(emailText).digest("hex");
    const expectedKey = `summary:acct-1:${expectedHash}`;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRedisGet.mockRejectedValueOnce(
      createUpstashError(
        `ERR auth failed, command was: ${JSON.stringify(["get", expectedKey])}`,
      ),
    );

    const result = await getSummary({
      emailAccountId: "acct-1",
      text: emailText,
    });

    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("Failed to read cached summary");
    expect(logged).toContain("UpstashError");
    expect(logged).not.toContain("ERR auth failed");
    expect(logged).not.toContain("command was:");
    expect(logged).not.toContain(expectedKey);
    expect(logged).not.toContain(expectedHash);
    expect(logged).not.toContain(emailText);
    expect(logged).not.toContain("Acme Corp");
  });

  it("does not throw and logs only the failure and error name when Redis save fails", async () => {
    const emailText = "Private contract terms for Acme Corp";
    const summaryText = "Confidential Q4 contract renewal terms";
    const expectedHash = createHash("sha256").update(emailText).digest("hex");
    const expectedKey = `summary:acct-1:${expectedHash}`;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRedisSet.mockRejectedValueOnce(
      createUpstashError(
        `ERR used memory > maxmemory, command was: ${JSON.stringify(["set", expectedKey, summaryText, "ex", NINETY_DAYS_SECONDS])}`,
      ),
    );

    await expect(
      saveSummary({
        emailAccountId: "acct-1",
        text: emailText,
        summary: summaryText,
      }),
    ).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("Failed to save cached summary");
    expect(logged).toContain("UpstashError");
    expect(logged).not.toContain("used memory");
    expect(logged).not.toContain("maxmemory");
    expect(logged).not.toContain("command was:");
    expect(logged).not.toContain(expectedKey);
    expect(logged).not.toContain(expectedHash);
    expect(logged).not.toContain(emailText);
    expect(logged).not.toContain("Acme Corp");
    expect(logged).not.toContain(summaryText);
    expect(logged).not.toContain("Confidential Q4");
  });

  it("logs unknown error name without leaking raw value on non-Error rejection", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRedisSet.mockRejectedValueOnce(
      'ERR failed, command was: ["set","summary:acct-1:hash","Secret summary"]',
    );

    await saveSummary({
      emailAccountId: "acct-1",
      text: "Private email body",
      summary: "Secret summary",
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("Failed to save cached summary");
    expect(logged).toContain("unknown");
    expect(logged).not.toContain("ERR failed");
    expect(logged).not.toContain("command was:");
    expect(logged).not.toContain("Secret summary");
  });
});

function createUpstashError(message: string) {
  const error = new Error(message);
  error.name = "UpstashError";
  return error;
}
