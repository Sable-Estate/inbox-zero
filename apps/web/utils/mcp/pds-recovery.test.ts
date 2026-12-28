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
    await expect(save("owned.pdf", content, drive.fetchFn)).rejects.toThrow(
      "still being saved",
    );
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
    const result = await save("stale.pdf", content, drive.fetchFn);
    expect(result.fileId).toBe("other-file");
    expect(drive.created).toBe(0);
    expect(memoryEntry("stale.pdf", content)).toEqual(other);
  });

  it("leaves another attempt's placeholder when create fails", async () => {
    const content = Buffer.from("create failure");
    const drive = makeDrive();
    const foreign = { status: "creating", token: "other-attempt" };
    const realFetch = drive.fetchFn;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v2/file/create")) {
        memory.store.set(
          ledgerKey("create.pdf", content),
          JSON.stringify(foreign),
        );
        throw new Error("create failed");
      }
      return realFetch(url, init);
    }) as unknown as typeof fetch;

    await expect(save("create.pdf", content, fetchFn)).rejects.toThrow(
      "create failed",
    );
    expect(memoryEntry("create.pdf", content)).toEqual(foreign);
  });

  it("never completes its own upload after losing the record during create", async () => {
    const content = Buffer.from("lost during create");
    const drive = makeDrive();
    const other = entry("other-file", "other-upload");
    const realFetch = drive.fetchFn;
    const completed: string[] = [];
    const puts: string[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://uploads.invalid/")) puts.push(url);
      if (url.endsWith("/v2/file/create"))
        memory.store.set(
          ledgerKey("lost-create.pdf", content),
          JSON.stringify(other),
        );
      if (url.endsWith("/v2/file/complete"))
        completed.push(JSON.parse(String(init?.body)).file_id);
      return realFetch(url, init);
    }) as unknown as typeof fetch;

    await save("lost-create.pdf", content, fetchFn);
    expect(completed).not.toContain("file-1");
    expect(
      puts.some((url) => url.startsWith("https://uploads.invalid/1/")),
    ).toBe(false);
  });

  it("stops without completing when the record is lost after reading begins", async () => {
    const content = Buffer.from("owned");
    const drive = makeDrive();
    const other = {
      ...entry("other-file", "other-upload"),
      size: content.length,
      status: "uploaded" as const,
    };
    const realFetch = drive.fetchFn;
    const completed: string[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://uploads.invalid/"))
        memory.store.set(
          ledgerKey("lost-stream.pdf", content),
          JSON.stringify(other),
        );
      if (url.endsWith("/v2/file/complete"))
        completed.push(JSON.parse(String(init?.body)).file_id);
      return realFetch(url, init);
    }) as unknown as typeof fetch;

    const source = {
      size: content.length,
      contentHash: contentHashOf(content),
      read: vi.fn().mockResolvedValueOnce(content).mockResolvedValueOnce(null),
    };
    const result = await uploadToPds({
      config,
      name: "lost-stream.pdf",
      content: source,
      mimeType: "application/pdf",
      personKey: "person-one",
      fetchFn,
    });
    expect(result.fileId).toBe("other-file");
    expect(completed).toEqual([]);
  });

  it("continues when the key becomes empty after reading begins", async () => {
    const content = Buffer.from("empty after read");
    const drive = makeDrive();
    const realFetch = drive.fetchFn;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://uploads.invalid/"))
        memory.store.delete(ledgerKey("empty-stream.pdf", content));
      return realFetch(url, init);
    }) as unknown as typeof fetch;
    await expect(
      save("empty-stream.pdf", content, fetchFn),
    ).resolves.toMatchObject({
      fileId: "file-1",
    });
  });

  it("stops claiming after ten waits without creating a file", async () => {
    const content = Buffer.from("busy");
    const drive = makeDrive();
    memory.store.set(
      ledgerKey("busy.pdf", content),
      JSON.stringify({ status: "creating", token: "other" }),
    );
    const sleepFn = vi.fn(async () => undefined);
    await expect(
      uploadToPds({
        config,
        name: "busy.pdf",
        content,
        mimeType: "application/pdf",
        personKey: "person-one",
        fetchFn: drive.fetchFn,
        sleepFn,
      }),
    ).rejects.toThrow("still being saved");
    expect(sleepFn).toHaveBeenCalledTimes(10);
    expect(drive.created).toBe(0);
  });

  it("returns the finished file when a creator's PUT fails after another completion", async () => {
    const content = Buffer.from("finished put");
    const drive = makeDrive();
    const realFetch = drive.fetchFn;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://uploads.invalid/"))
        return new Response("already completed", { status: 400 });
      if (url.endsWith("/v2/file/get"))
        return Response.json({ file_id: "file-1", size: content.length });
      return realFetch(url, init);
    }) as unknown as typeof fetch;
    await expect(
      save("finished-put.pdf", content, fetchFn),
    ).resolves.toMatchObject({
      fileId: "file-1",
    });
  });

  it("returns the finished file when a joined attempt cannot renew its address", async () => {
    const content = Buffer.from("finished address");
    memory.store.set(
      ledgerKey("finished-address.pdf", content),
      JSON.stringify({
        ...entry("other-file", "other-upload"),
        size: content.length,
      }),
    );
    const drive = makeDrive();
    const realFetch = drive.fetchFn;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v2/file/get_upload_url"))
        throw new Error("upload already completed");
      if (url.endsWith("/v2/file/get"))
        return Response.json({ file_id: "other-file", size: content.length });
      return realFetch(url, init);
    }) as unknown as typeof fetch;
    await expect(
      save("finished-address.pdf", content, fetchFn),
    ).resolves.toMatchObject({ fileId: "other-file" });
  });

  it("lets two stale-record saves finish the same replacement", async () => {
    const content = Buffer.from("stale race");
    seedStale("stale-race.pdf", content);
    const drive = makeDrive();
    const realFetch = drive.fetchFn;
    let creates = 0;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v2/file/create")) creates++;
      if (url.endsWith("/v2/file/get")) {
        const { file_id } = JSON.parse(String(init?.body));
        if (file_id === "lost-file")
          return Response.json({
            file_id,
            size: content.length,
            trashed: true,
          });
      }
      return realFetch(url, init);
    }) as unknown as typeof fetch;
    const sleepFn = async () => undefined;

    const results = await Promise.all(
      [0, 1].map(() =>
        uploadToPds({
          config,
          name: "stale-race.pdf",
          content,
          mimeType: "application/pdf",
          personKey: "person-one",
          fetchFn,
          sleepFn,
        }),
      ),
    );
    expect(results.map(({ fileId }) => fileId)).toEqual(["file-1", "file-1"]);
    expect(creates).toBe(1);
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
  files.set("other-file", { size: 5, available: true });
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
    if (url.endsWith("/v2/file/get_upload_url")) {
      const partNumber = body.part_info_list?.[0]?.part_number ?? 1;
      return Response.json({
        part_info_list: [
          {
            part_number: partNumber,
            upload_url: `https://uploads.invalid/other/${partNumber}`,
          },
        ],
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
