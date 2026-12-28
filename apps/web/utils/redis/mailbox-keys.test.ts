import { readdir, readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { clearMailboxCache, MAILBOX_KEY_COVERAGE } from "./mailbox-keys";

const { redisMock } = vi.hoisted(() => ({
  redisMock: { del: vi.fn(), scan: vi.fn() },
}));
vi.mock("@/utils/redis", () => ({ redis: redisMock }));
vi.mock("@/utils/redis/account-validation", () => ({
  invalidateAccountValidation: vi.fn(),
}));

import { invalidateAccountValidation } from "@/utils/redis/account-validation";

const id = "mailbox";
const otherId = "mailbox-other";

function mailboxKeys(accountId: string, email: string) {
  const hash = createHash("sha256").update(accountId).digest("hex");
  return [
    `categorization-progress:${accountId}`,
    `contact-photos:${accountId}`,
    `email-provider-rate-limit:${accountId}`,
    `gmail-history-catch-up:${accountId}`,
    `gmail:labels:${accountId}`,
    `gmail:send-as:${accountId}`,
    `local-mail-interest:${accountId}`,
    `local-mail-hint-cooldown:${accountId}`,
    `outlook:folder-ids:${accountId}`,
    `outlook:category-map:${accountId}`,
    `outlook-rate-limit-catch-up:${accountId}`,
    `reply:${accountId}:message`,
    `summary:${accountId}:hash`,
    `follow-up:processed-history:${accountId}:NEWSLETTER`,
    `provider-issue-cleanup:${accountId}:reason`,
    `reply-tracker:outbound-message:${accountId}:message`,
    `reply-tracker:outbound-thread-status:${accountId}:thread:message`,
    `filing-reply-answer:${accountId}:message`,
    `processing-message:${email}:message`,
    `message-done:${email}:message`,
    `message-moved-in:${email}:message`,
    `thread:${accountId}:job:thread`,
    `draft-attachment-upload:${accountId}:upload`,
    `compose-session-draft:${accountId}:session`,
    `label-counts:${accountId}`,
    `mailbox-push-cooldown:${accountId}`,
    `persona-analysis:${accountId}`,
    `behavior-analysis:${accountId}`,
    `writing-style-analysis:${accountId}`,
    `local-mail-folder-id:${accountId}:inbox`,
    `local-mail-categories:${accountId}`,
    `local-mail-budget:google:${accountId}:total`,
    `local-mail-budget:microsoft:${accountId}:active`,
    `digest:summary-limit:${accountId}`,
    `first-event:${accountId}:event`,
    `usage-email-account:${accountId}`,
    `thread-page:v2:${hash}:deleted`,
  ];
}

describe("clearMailboxCache", () => {
  let keys: Set<string>;

  beforeEach(() => {
    vi.clearAllMocks();
    keys = new Set([
      ...mailboxKeys(id, "removed@example.com"),
      ...mailboxKeys(otherId, "other@example.com"),
    ]);
    redisMock.del.mockImplementation(async (...deleted: string[]) => {
      for (const key of deleted) keys.delete(key);
      return deleted.length;
    });
    redisMock.scan.mockImplementation(async (_cursor, { match }) => {
      const expression = new RegExp(
        `^${match.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
      );
      return ["0", [...keys].filter((key) => expression.test(key))];
    });
  });

  it("clears only the removed mailbox's keys and preserves the required keys", async () => {
    await clearMailboxCache({
      userId: "user-1",
      emailAccountId: id,
      email: "removed@example.com",
    });

    expect([...keys].filter((key) => key.includes(id)).sort()).toEqual(
      [
        `usage-email-account:${id}`,
        ...mailboxKeys(otherId, "other@example.com").filter((key) =>
          key.includes(id),
        ),
      ].sort(),
    );
    expect(
      keys.has(
        `thread-page:v2:${createHash("sha256").update(id).digest("hex")}:deleted`,
      ),
    ).toBe(true);
    expect(
      [...keys].filter((key) => key.includes("other@example.com")),
    ).toEqual(
      mailboxKeys(otherId, "other@example.com").filter((key) =>
        key.includes("other@example.com"),
      ),
    );
    expect(invalidateAccountValidation).toHaveBeenCalledWith({
      userId: "user-1",
      emailAccountId: id,
    });
  });

  it("starts every scan before the first one answers", async () => {
    let started = 0;
    const release: (() => void)[] = [];
    redisMock.scan.mockImplementation(
      () =>
        new Promise((resolve) => {
          started++;
          release.push(() => resolve(["0", []]));
        }),
    );
    const done = clearMailboxCache({
      userId: "user-1",
      emailAccountId: id,
      email: "removed@example.com",
    });
    await vi.waitFor(() => expect(started).toBe(17));
    for (const r of release) r();
    await done;
  });

  it("deletes the other families and the access answer when the message-done scan fails, logging no address", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const scan = redisMock.scan.getMockImplementation()!;
    redisMock.scan.mockImplementation(async (cursor, options) => {
      if (options.match.startsWith("message-done:")) {
        const error = new Error(
          'ERR failed, command was: ["scan",0,"match","message-done:removed@example.com:*"]',
        );
        error.name = "UpstashError";
        throw error;
      }
      return scan(cursor, options);
    });
    await clearMailboxCache({
      userId: "user-1",
      emailAccountId: id,
      email: "removed@example.com",
    });
    expect(keys.has("message-moved-in:removed@example.com:message")).toBe(
      false,
    );
    expect(keys.has(`first-event:${id}:event`)).toBe(false);
    expect(keys.has("message-done:removed@example.com:message")).toBe(true);
    expect(invalidateAccountValidation).toHaveBeenCalled();
    expectOneLog(errorSpy, "message-done");
  });

  it("deletes every scanned family and the access answer when the fixed-key delete fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const del = redisMock.del.getMockImplementation()!;
    redisMock.del.mockImplementation(async (...deleted: string[]) => {
      if (deleted.includes(`contact-photos:${id}`))
        throw new Error(
          'ERR failed, command was: ["del","contact-photos:mailbox"]',
        );
      return del(...deleted);
    });
    await clearMailboxCache({
      userId: "user-1",
      emailAccountId: id,
      email: "removed@example.com",
    });
    expect(keys.has("message-done:removed@example.com:message")).toBe(false);
    expect(keys.has(`first-event:${id}:event`)).toBe(false);
    expect(invalidateAccountValidation).toHaveBeenCalled();
    expectOneLog(errorSpy, "fixed-keys");
  });

  it("resolves when Redis is down", async () => {
    redisMock.del.mockRejectedValue(new Error("fixture Redis outage"));
    redisMock.scan.mockRejectedValue(new Error("fixture Redis outage"));

    await expect(
      clearMailboxCache({
        userId: "user-1",
        emailAccountId: id,
        email: "removed@example.com",
      }),
    ).resolves.toBeUndefined();
  });
});

function expectOneLog(spy: ReturnType<typeof vi.spyOn>, family: string) {
  expect(spy).toHaveBeenCalledTimes(1);
  const logged = spy.mock.calls.flat().join(" ");
  expect(logged).toContain(family);
  expect(logged).not.toContain("removed@example.com");
  expect(logged).not.toContain("command was:");
}

describe("mailbox key coverage", () => {
  it("registers every Redis file that builds a key with a mailbox id", async () => {
    const directory = new URL(".", import.meta.url).pathname;
    const files = await readdir(directory);
    const uncovered: string[] = [];

    for (const file of files) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      if (
        [
          "index.ts",
          "mailbox-keys.ts",
          "usage.ts",
          "thread-page-buffer.ts",
        ].includes(file)
      )
        continue;
      const source = await readFile(`${directory}/${file}`, "utf8");
      if (
        /`[^`]*\$\{[^}]*emailAccountId/.test(source) &&
        !MAILBOX_KEY_COVERAGE.has(file)
      ) {
        uncovered.push(file);
      }
    }

    expect(uncovered).toEqual([]);
  });
});
