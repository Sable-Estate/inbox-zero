import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";
import { getPdsConfig, uploadToPds } from "@/utils/mcp/pds";
import {
  contentHashOf,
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
const config = getPdsConfig({
  PDS_DOMAIN_ID: "made-up",
  PDS_ACCESS_KEY_ID: "made-up",
  PDS_ACCESS_KEY_SECRET: "made-up",
  PDS_DRIVE_ID: "drive-one",
})!;

beforeEach(() => {
  memory.store.clear();
  memory.ttls.clear();
  vi.restoreAllMocks();
});

describe("server upload record recovery", () => {
  it("restores during part two after both initial saves fail", async () => {
    const content = Buffer.alloc(2 * PDS_PART_BYTES + 1, 1);
    const drive = makeDrive();
    failNextSaves(2);
    await save("parts.pdf", content, drive.fetchFn);
    expect(drive.created).toBe(1);
    await save("parts.pdf", content, drive.fetchFn);
    expect(drive.created).toBe(1);
  });

  it("restores at finish when every earlier record write fails", async () => {
    const content = Buffer.from("one part");
    const drive = makeDrive();
    const realEval = memory.eval.bind(memory);
    let finishing = false;
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-finish")) finishing = true;
      if (
        script.startsWith("-- op: upload-part") ||
        (script.startsWith("-- op: upload-save") && !finishing)
      )
        throw new Error("made-up outage");
      return realEval(script, keys, args);
    });
    failOldSetWrites(() => finishing);
    await save("one.pdf", content, drive.fetchFn);
    expect(memoryEntry("one.pdf", content)).toMatchObject({
      uploadId: "upload-1",
      status: "uploaded",
    });
    await save("one.pdf", content, drive.fetchFn);
    expect(drive.created).toBe(1);
  });

  it("never replaces another attempt's record during saves, parts, or finish", async () => {
    const content = Buffer.from("owned");
    const drive = makeDrive();
    const other = entry("other-file", "other-upload");
    const realEval = memory.eval.bind(memory);
    let saves = 0;
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-save")) {
        saves++;
        if (saves === 1) throw new Error("made-up outage");
        memory.store.set(keys[0]!, JSON.stringify(other));
      }
      return realEval(script, keys, args);
    });
    const realSet = memory.set.bind(memory);
    vi.spyOn(memory, "set").mockImplementation(async (key, value, options) => {
      if (!options?.nx && (value as UploadLedgerEntry).uploadId) {
        saves++;
        if (saves === 1) throw new Error("made-up outage");
        memory.store.set(key, JSON.stringify(other));
      }
      return realSet(key, value, options);
    });
    await save("owned.pdf", content, drive.fetchFn);
    expect(memoryEntry("owned.pdf", content)).toEqual(other);
    expect(drive.created).toBe(1);
  });

  it("does not reset another attempt's finished record", async () => {
    const content = Buffer.from("stale");
    const drive = makeDrive();
    seedStale("stale.pdf", content);
    const other = {
      ...entry("other-file", "other-upload"),
      status: "uploaded" as const,
    };
    const realEval = memory.eval.bind(memory);
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-reset"))
        memory.store.set(keys[0]!, JSON.stringify(other));
      return realEval(script, keys, args);
    });
    const realSet = memory.set.bind(memory);
    vi.spyOn(memory, "set").mockImplementation(async (key, value, options) => {
      if ((value as { status?: string }).status === "creating" && !options?.nx)
        memory.store.set(key, JSON.stringify(other));
      return realSet(key, value, options);
    });
    await save("stale.pdf", content, drive.fetchFn);
    expect(memoryEntry("stale.pdf", content)).toEqual(other);
  });

  it("restores over the stale record at the first part after reset and saves fail", async () => {
    const content = Buffer.from("stale restore");
    const drive = makeDrive();
    seedStale("restore.pdf", content);
    const realEval = memory.eval.bind(memory);
    let saves = 0;
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-reset"))
        throw new Error("made-up outage");
      if (script.startsWith("-- op: upload-save") && ++saves <= 2)
        throw new Error("made-up outage");
      return realEval(script, keys, args);
    });
    const realSet = memory.set.bind(memory);
    vi.spyOn(memory, "set").mockImplementation(async (key, value, options) => {
      const status = (value as { status?: string }).status;
      if (status === "creating" && !options?.nx)
        throw new Error("made-up outage");
      if (status && status !== "creating" && ++saves <= 2)
        throw new Error("made-up outage");
      return realSet(key, value, options);
    });
    await save("restore.pdf", content, drive.fetchFn);
    expect(memoryEntry("restore.pdf", content)).toMatchObject({
      fileId: "file-1",
      uploadId: "upload-1",
      status: "uploaded",
    });
    await save("restore.pdf", content, drive.fetchFn);
    expect(drive.created).toBe(1);
  });

  it("recovers when only reset fails", async () => {
    const content = Buffer.from("reset failure");
    const drive = makeDrive();
    seedStale("reset.pdf", content);
    const realEval = memory.eval.bind(memory);
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-reset"))
        throw new Error("made-up outage");
      return realEval(script, keys, args);
    });
    await save("reset.pdf", content, drive.fetchFn);
    await save("reset.pdf", content, drive.fetchFn);
    expect(drive.created).toBe(1);
  });

  it("recovers at the pre-part save when reset and the first save fail", async () => {
    const content = Buffer.from("pre-part");
    const drive = makeDrive();
    seedStale("pre-part.pdf", content);
    const realEval = memory.eval.bind(memory);
    let failedSave = false;
    vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
      if (script.startsWith("-- op: upload-reset"))
        throw new Error("made-up outage");
      if (script.startsWith("-- op: upload-save") && !failedSave) {
        failedSave = true;
        throw new Error("made-up outage");
      }
      return realEval(script, keys, args);
    });
    await save("pre-part.pdf", content, drive.fetchFn);
    expect(memoryEntry("pre-part.pdf", content)).toMatchObject({
      uploadId: "upload-1",
      status: "uploaded",
    });
    await save("pre-part.pdf", content, drive.fetchFn);
    expect(drive.created).toBe(1);
  });
});

async function save(name: string, content: Buffer, fetchFn: typeof fetch) {
  return uploadToPds({
    config,
    name,
    content,
    mimeType: "application/pdf",
    personKey: "person-one",
    fetchFn,
  });
}

function makeDrive() {
  const files = new Map<string, { size: number; available: boolean }>();
  let created = 0;
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://uploads.invalid/"))
      return new Response(null, { status: 200 });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/v2/file/create")) {
      created++;
      files.set(`file-${created}`, { size: body.size, available: false });
      return Response.json({
        file_id: `file-${created}`,
        upload_id: `upload-${created}`,
        part_info_list: Array.from(
          { length: Math.max(1, Math.ceil(body.size / PDS_PART_BYTES)) },
          (_, index) => ({
            part_number: index + 1,
            upload_url: `https://uploads.invalid/${created}/${index + 1}`,
          }),
        ),
      });
    }
    if (url.endsWith("/v2/file/complete")) {
      files.get(body.file_id)!.available = true;
      return Response.json({ size: files.get(body.file_id)!.size });
    }
    if (url.endsWith("/v2/file/get")) {
      const file = files.get(body.file_id);
      if (!file?.available) return Response.json({}, { status: 404 });
      return Response.json({ file_id: body.file_id, size: file.size });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
  return {
    fetchFn,
    get created() {
      return created;
    },
  };
}

function failNextSaves(count: number) {
  const realEval = memory.eval.bind(memory);
  const realSet = memory.set.bind(memory);
  let saves = 0;
  vi.spyOn(memory, "eval").mockImplementation(async (script, keys, args) => {
    if (script.startsWith("-- op: upload-save") && saves++ < count)
      throw new Error("made-up outage");
    return realEval(script, keys, args);
  });
  vi.spyOn(memory, "set").mockImplementation(async (key, value, options) => {
    if (
      !options?.nx &&
      (value as { status?: string }).status !== "creating" &&
      saves++ < count
    )
      throw new Error("made-up outage");
    return realSet(key, value, options);
  });
}

function failOldSetWrites(finishing: () => boolean) {
  const realSet = memory.set.bind(memory);
  vi.spyOn(memory, "set").mockImplementation(async (key, value, options) => {
    if (!options?.nx && !finishing()) throw new Error("made-up outage");
    return realSet(key, value, options);
  });
}

function seedStale(name: string, content: Buffer) {
  memory.store.set(
    ledgerKey(name, content),
    JSON.stringify({
      ...entry("lost-file", "stale-upload"),
      status: "uploaded",
    }),
  );
}

function memoryEntry(name: string, content: Buffer) {
  return JSON.parse(memory.store.get(ledgerKey(name, content))!);
}

function ledgerKey(name: string, content: Buffer) {
  return uploadLedgerKey({
    personKey: "person-one",
    driveId: "drive-one",
    parentFileId: "root",
    name,
    contentHash: contentHashOf(content),
  });
}

function entry(fileId: string, uploadId: string): UploadLedgerEntry {
  return { fileId, uploadId, size: 5, completedParts: [], status: "uploading" };
}
