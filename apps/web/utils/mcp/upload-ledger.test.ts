import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  addCompletedUploadPart,
  contentHashOf,
  deleteOwnedUploadLedgerEntry,
  getUploadLedgerEntry,
  markUploadUploaded,
  replaceUploadedWithReservation,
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
    expect(await markUploadUploaded(key, "up1")).toMatchObject({
      completedParts: [],
    });
    expect(await addCompletedUploadPart(key, 1, "up1")).toMatchObject({
      completedParts: [1],
      status: "uploaded",
    });
  });

  it("keeps both parts when they finish together", async () => {
    await Promise.all([
      addCompletedUploadPart(key, 1, "up1"),
      addCompletedUploadPart(key, 2, "up1"),
    ]);
    expect(await getUploadLedgerEntry(key)).toMatchObject({
      completedParts: [1, 2],
    });
  });

  it("keeps a late part when it races completion", async () => {
    await Promise.all([
      markUploadUploaded(key, "up1"),
      addCompletedUploadPart(key, 1, "up1"),
    ]);
    expect(await getUploadLedgerEntry(key)).toMatchObject({
      completedParts: [1],
      status: "uploaded",
    });
  });
});

describe("reserveUploadSlot", () => {
  it("claims a fresh key and recognizes only its own placeholder", async () => {
    const key = "pds-upload:reserve-1";
    expect(await reserveUploadSlot(key, "mine")).toBe(true);
    expect(await reserveUploadSlot(key, "other")).toBe(false);
    expect(await reserveUploadSlot(key, "mine")).toBe(true);
    expect(await getUploadLedgerEntry(key)).toEqual({
      status: "creating",
      token: "mine",
    });
  });

  it("replaces only the stale finished upload with an owned reservation", async () => {
    const key = "pds-upload:reserve-2";
    await saveUploadLedgerEntry(key, {
      fileId: "f1",
      uploadId: "up1",
      size: 10,
      completedParts: [1],
      status: "uploaded",
    });
    expect(await replaceUploadedWithReservation(key, "other", "mine")).toBe(
      false,
    );
    expect(await getUploadLedgerEntry(key)).toMatchObject({ uploadId: "up1" });
    expect(await replaceUploadedWithReservation(key, "up1", "mine")).toBe(true);
    expect(await getUploadLedgerEntry(key)).toEqual({
      status: "creating",
      token: "mine",
    });
    expect(await replaceUploadedWithReservation(key, "up1", "mine")).toBe(true);
  });

  it("does not let another upload change parts or finish the record", async () => {
    const key = "pds-upload:owned-progress";
    await saveUploadLedgerEntry(key, {
      fileId: "f1",
      uploadId: "up1",
      size: 10,
      completedParts: [],
      status: "uploading",
    });
    expect(await addCompletedUploadPart(key, 1, "other")).toBeNull();
    expect(await markUploadUploaded(key, "other")).toBeNull();
    expect(await getUploadLedgerEntry(key)).toMatchObject({
      uploadId: "up1",
      completedParts: [],
      status: "uploading",
    });
  });

  it("saves only over nothing, its reservation, its upload, or the named stale upload", async () => {
    const key = "pds-upload:atomic-save";
    const entry: UploadLedgerEntry = {
      fileId: "f2",
      uploadId: "up2",
      size: 10,
      completedParts: [],
      status: "uploading",
    };
    expect(await saveUploadLedgerEntry(key, entry, "mine")).toBe(true);
    await deleteOwnedUploadLedgerEntry(key, { uploadId: "up2" });
    await reserveUploadSlot(key, "mine");
    expect(await saveUploadLedgerEntry(key, entry, "other")).toBe(false);
    expect(await saveUploadLedgerEntry(key, entry, "mine")).toBe(true);
    memory.store.set(
      key,
      JSON.stringify({ ...entry, uploadId: "stale", status: "uploaded" }),
    );
    expect(await saveUploadLedgerEntry(key, entry, "mine")).toBe(false);
    expect(await saveUploadLedgerEntry(key, entry, "mine", "other")).toBe(
      false,
    );
    expect(await saveUploadLedgerEntry(key, entry, "mine", "stale")).toBe(true);
  });

  it("deletes only an owned placeholder or unfinished upload", async () => {
    const key = "pds-upload:reserve-3";
    await reserveUploadSlot(key, "mine");
    await deleteOwnedUploadLedgerEntry(key, { token: "other" });
    expect(await getUploadLedgerEntry(key)).not.toBeNull();
    await deleteOwnedUploadLedgerEntry(key, { token: "mine" });
    expect(await getUploadLedgerEntry(key)).toBeNull();
    await saveUploadLedgerEntry(key, {
      fileId: "f1",
      uploadId: "up1",
      size: 10,
      completedParts: [],
      status: "uploaded",
    });
    await deleteOwnedUploadLedgerEntry(key, { uploadId: "up1" });
    expect(await getUploadLedgerEntry(key)).not.toBeNull();
  });

  it("never touches an old placeholder without a token", async () => {
    const key = "pds-upload:old-placeholder";
    const old = { status: "creating" };
    memory.store.set(key, JSON.stringify(old));
    expect(await reserveUploadSlot(key, "mine")).toBe(false);
    expect(await saveUploadLedgerEntry(key, entry("up1"), "mine")).toBe(false);
    await deleteOwnedUploadLedgerEntry(key, { token: "mine" });
    expect(await getUploadLedgerEntry(key)).toEqual(old);
  });

  it("keeps completed parts and uploaded status on a late save", async () => {
    const key = "pds-upload:late-save";
    memory.store.set(
      key,
      JSON.stringify({
        ...entry("up1"),
        completedParts: [1, 2],
        status: "uploaded",
      }),
    );
    expect(await saveUploadLedgerEntry(key, entry("up1"), "mine")).toBe(true);
    expect(await getUploadLedgerEntry(key)).toMatchObject({
      completedParts: [1, 2],
      status: "uploaded",
    });
  });
});

function entry(uploadId: string): UploadLedgerEntry {
  return {
    fileId: "f1",
    uploadId,
    size: 10,
    completedParts: [],
    status: "uploading",
  };
}
