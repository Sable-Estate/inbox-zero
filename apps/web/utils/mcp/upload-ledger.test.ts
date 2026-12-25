import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  contentHashOf,
  getUploadLedgerEntry,
  saveUploadLedgerEntry,
  uploadLedgerKey,
  type UploadLedgerEntry,
} from "@/utils/mcp/upload-ledger";

vi.mock("@/utils/redis", async () => {
  const { createMemoryRedis } = await import("@/utils/__mocks__/memory-redis");
  return { redis: createMemoryRedis() };
});

const memory = redis as unknown as ReturnType<
  typeof import("@/utils/__mocks__/memory-redis").createMemoryRedis
>;

beforeEach(() => {
  memory.store.clear();
  memory.ttls.clear();
});

describe("uploadLedgerKey", () => {
  it("is the same key for the same person, drive, folder, name and content", () => {
    const args = {
      personKey: "user-1",
      driveId: "d1",
      parentFileId: "root",
      name: "a.pdf",
      contentHash: "hash-a",
    };
    expect(uploadLedgerKey(args)).toBe(uploadLedgerKey({ ...args }));
  });

  it("differs when any one field differs", () => {
    const base = {
      personKey: "user-1",
      driveId: "d1",
      parentFileId: "root",
      name: "a.pdf",
      contentHash: "hash-a",
    };
    const variants = [
      { ...base, personKey: "user-2" },
      { ...base, driveId: "d2" },
      { ...base, parentFileId: "folder-2" },
      { ...base, name: "b.pdf" },
      { ...base, contentHash: "hash-b" },
    ];
    const baseKey = uploadLedgerKey(base);
    for (const variant of variants)
      expect(uploadLedgerKey(variant)).not.toBe(baseKey);
  });
});

describe("contentHashOf", () => {
  it("is the same hash for the same bytes and different for different bytes", () => {
    expect(contentHashOf(Buffer.from("x"))).toBe(
      contentHashOf(Buffer.from("x")),
    );
    expect(contentHashOf(Buffer.from("x"))).not.toBe(
      contentHashOf(Buffer.from("y")),
    );
  });
});

describe("the ledger round-trip", () => {
  it("returns null before anything is saved, then the saved entry", async () => {
    const key = uploadLedgerKey({
      personKey: "user-1",
      driveId: "d1",
      parentFileId: "root",
      name: "a.pdf",
      contentHash: "hash-a",
    });
    expect(await getUploadLedgerEntry(key)).toBeNull();

    const entry: UploadLedgerEntry = {
      fileId: "f1",
      uploadId: "up1",
      size: 10,
      completedParts: [1],
      partUrls: { 2: "https://oss.example.com/put-2" },
      status: "uploading",
    };
    await saveUploadLedgerEntry(key, entry);
    expect(await getUploadLedgerEntry(key)).toEqual(entry);
  });
});
