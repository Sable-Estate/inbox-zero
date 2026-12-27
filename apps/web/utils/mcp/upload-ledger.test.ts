import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  addCompletedUploadPart,
  clearUploadLedgerEntry,
  contentHashOf,
  getUploadLedgerEntry,
  markCreating,
  markUploadUploaded,
  reserveUploadSlot,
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
      status: "uploading",
    };
    await saveUploadLedgerEntry(key, entry);
    expect(await getUploadLedgerEntry(key)).toEqual(entry);
  });
});

describe("atomic upload progress", () => {
  const key = "pds-upload:atomic-progress";

  beforeEach(async () => {
    await saveUploadLedgerEntry(key, {
      fileId: "f1",
      uploadId: "up1",
      size: 10,
      completedParts: [],
      status: "uploading",
    });
  });

  it("keeps no-part records as lists and adds a one-part record", async () => {
    expect(await markUploadUploaded(key)).toMatchObject({ completedParts: [] });
    expect(await addCompletedUploadPart(key, 1)).toMatchObject({
      completedParts: [1],
      status: "uploaded",
    });
  });

  it("keeps both parts when they finish together", async () => {
    await Promise.all([
      addCompletedUploadPart(key, 1),
      addCompletedUploadPart(key, 2),
    ]);
    expect(await getUploadLedgerEntry(key)).toMatchObject({
      completedParts: [1, 2],
    });
  });

  it("keeps a late part when it races completion", async () => {
    await Promise.all([
      markUploadUploaded(key),
      addCompletedUploadPart(key, 1),
    ]);
    expect(await getUploadLedgerEntry(key)).toMatchObject({
      completedParts: [1],
      status: "uploaded",
    });
  });
});

describe("reserveUploadSlot", () => {
  it("claims a fresh key, and a second claim on the same key fails", async () => {
    const key = "pds-upload:reserve-1";
    expect(await reserveUploadSlot(key)).toBe(true);
    expect(await reserveUploadSlot(key)).toBe(false);
    expect(await getUploadLedgerEntry(key)).toEqual({ status: "creating" });
  });

  it("markCreating resets an existing key so a fresh upload can start", async () => {
    const key = "pds-upload:reserve-2";
    await saveUploadLedgerEntry(key, {
      fileId: "f1",
      uploadId: "up1",
      size: 10,
      completedParts: [1],
      status: "uploaded",
    });
    await markCreating(key);
    expect(await getUploadLedgerEntry(key)).toEqual({ status: "creating" });
  });

  it("clearUploadLedgerEntry frees the key for an immediate fresh claim", async () => {
    const key = "pds-upload:reserve-3";
    await reserveUploadSlot(key);
    await clearUploadLedgerEntry(key);
    expect(await getUploadLedgerEntry(key)).toBeNull();
    expect(await reserveUploadSlot(key)).toBe(true);
  });
});
