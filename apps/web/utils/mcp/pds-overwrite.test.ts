import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRedis } from "@/utils/__mocks__/memory-redis";
import { PDS_PART_BYTES } from "@/utils/mcp/pds-browser";
import type { PdsConfig } from "@/utils/mcp/pds";
import { createHash } from "node:crypto";
import { saveNewVersion, SaveVersionError } from "./pds-overwrite";

const h = vi.hoisted(() => ({ memory: null as unknown }));
vi.mock("@/utils/redis", () => ({
  get redis() {
    return h.memory;
  },
}));

beforeEach(() => {
  h.memory = createMemoryRedis();
});

const config: PdsConfig = {
  domainId: "d1",
  apiKey: "key",
  parentFileId: "root",
  endpoint: "https://drive.example.test",
  shareBaseUrl: "https://share.example.test/s/",
};

function harness() {
  const calls: {
    url: string;
    body?: Record<string, unknown>;
    bytes?: number;
  }[] = [];
  const fetchFn = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://upload.example.test/")) {
        const body = init?.body as Uint8Array;
        calls.push({ url, bytes: body.byteLength });
        return new Response("", { status: 200 });
      }
      const body = JSON.parse(String(init?.body));
      calls.push({ url: url.replace(config.endpoint, ""), body });
      if (url.endsWith("/v2/file/get"))
        return Response.json({
          file_id: "f1",
          name: "a.docx",
          type: "file",
          parent_file_id: "p1",
          content_type: "application/x",
          updated_at: "2026-12-27T10:00:00.000Z",
        });
      if (url.endsWith("/v2/file/create"))
        return Response.json({
          file_id: "f1",
          upload_id: "u1",
          part_info_list: (
            body.part_info_list as { part_number: number }[]
          ).map((p) => ({
            part_number: p.part_number,
            upload_url: `https://upload.example.test/${p.part_number}`,
          })),
        });
      return Response.json({ name: "a.docx", size: 1 });
    },
  ) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function streamOf(sizes: number[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const n of sizes) controller.enqueue(new Uint8Array(n).fill(7));
      controller.close();
    },
  });
}

describe("saveNewVersion", () => {
  it("writes to the same file in 8 MB parts, then completes", async () => {
    const { calls, fetchFn } = harness();
    const size = PDS_PART_BYTES * 2 + 5;
    await saveNewVersion({
      config,
      driveId: "drive-1",
      fileId: "f1",
      size,
      body: streamOf([PDS_PART_BYTES - 3, PDS_PART_BYTES + 3, 5]),
      fetchFn,
    });
    const create = calls.find((c) => c.url === "/v2/file/create")!;
    expect(create.body).toMatchObject({
      file_id: "f1",
      drive_id: "drive-1",
      size,
      name: "a.docx",
      parent_file_id: "p1",
    });
    expect(calls.filter((c) => c.bytes).map((c) => c.bytes)).toEqual([
      PDS_PART_BYTES,
      PDS_PART_BYTES,
      5,
    ]);
    expect(calls.at(-1)!.url).toBe("/v2/file/complete");
  });

  it("refuses an empty body and writes nothing", async () => {
    const { calls, fetchFn } = harness();
    await expect(
      saveNewVersion({
        config,
        driveId: "d",
        fileId: "f1",
        size: 0,
        body: streamOf([]),
        fetchFn,
      }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("leaves the old content when the body is cut off", async () => {
    const { calls, fetchFn } = harness();
    await expect(
      saveNewVersion({
        config,
        driveId: "d",
        fileId: "f1",
        size: 100,
        body: streamOf([40]),
        fetchFn,
      }),
    ).rejects.toThrow(/cut off/i);
    expect(calls.some((c) => c.url === "/v2/file/complete")).toBe(false);
  });

  it("refuses a body longer than announced", async () => {
    const { calls, fetchFn } = harness();
    await expect(
      saveNewVersion({
        config,
        driveId: "d",
        fileId: "f1",
        size: 10,
        body: streamOf([40]),
        fetchFn,
      }),
    ).rejects.toThrow();
    expect(calls.some((c) => c.url === "/v2/file/complete")).toBe(false);
  });

  describe("a change while the save runs", () => {
    function changing(afterUpload: Record<string, unknown>) {
      let uploaded = false;
      const calls: string[] = [];
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith("https://upload.example.test/")) {
            uploaded = true;
            return new Response("", { status: 200 });
          }
          calls.push(url.replace(config.endpoint, ""));
          const body = JSON.parse(String(init?.body));
          if (url.endsWith("/v2/file/get"))
            return Response.json({
              file_id: "f1",
              name: "a.docx",
              type: "file",
              parent_file_id: "p1",
              updated_at: uploaded
                ? "2026-12-27T09:00:00.000Z"
                : "2026-12-27T10:00:00.000Z",
              ...(uploaded ? afterUpload : {}),
            });
          if (url.endsWith("/v2/file/create"))
            return Response.json({
              upload_id: "u1",
              part_info_list: (
                body.part_info_list as { part_number: number }[]
              ).map((p) => ({
                part_number: p.part_number,
                upload_url: `https://upload.example.test/${p.part_number}`,
              })),
            });
          return Response.json({ name: "a.docx", size: 1 });
        },
      ) as unknown as typeof fetch;
      return { calls, fetchFn };
    }

    it("writes nothing when an older version was restored in the middle of the upload", async () => {
      const { calls, fetchFn } = changing({});
      await expect(
        saveNewVersion({
          config,
          driveId: "drive-1",
          fileId: "f1",
          size: 5,
          body: streamOf([5]),
          fetchFn,
          expectedUpdatedAt: "2026-12-27T10:00:00.000Z",
        }),
      ).rejects.toMatchObject({ code: "changed" });
      expect(calls).not.toContain("/v2/file/complete");
    });

    it("answers as saved, without writing, when the file now holds exactly this content", async () => {
      const hash = createHash("sha1")
        .update(new Uint8Array(5).fill(7))
        .digest("hex");
      const { calls, fetchFn } = changing({ content_hash: hash.toUpperCase() });
      const result = await saveNewVersion({
        config,
        driveId: "drive-1",
        fileId: "f1",
        size: 5,
        body: streamOf([5]),
        fetchFn,
        expectedUpdatedAt: "2026-12-27T10:00:00.000Z",
      });
      expect(result).toMatchObject({ unchanged: true });
      expect(calls).not.toContain("/v2/file/complete");
    });

    it("is a SaveVersionError", () => {
      expect(new SaveVersionError("changed", "x").code).toBe("changed");
    });
  });

  describe("a drive that names no time for the file", () => {
    function untimed({
      startTime,
      afterUpload,
    }: {
      startTime?: string;
      afterUpload: Record<string, unknown>;
    }) {
      let uploaded = false;
      const calls: string[] = [];
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith("https://upload.example.test/")) {
            uploaded = true;
            return new Response("", { status: 200 });
          }
          calls.push(url.replace(config.endpoint, ""));
          const body = JSON.parse(String(init?.body));
          if (url.endsWith("/v2/file/get"))
            return Response.json({
              name: "a.docx",
              type: "file",
              parent_file_id: "p1",
              ...(uploaded ? afterUpload : { updated_at: startTime }),
            });
          if (url.endsWith("/v2/file/create"))
            return Response.json({
              upload_id: "u1",
              part_info_list: (
                body.part_info_list as { part_number: number }[]
              ).map((p) => ({
                part_number: p.part_number,
                upload_url: `https://upload.example.test/${p.part_number}`,
              })),
            });
          return Response.json({ name: "a.docx", size: 5 });
        },
      ) as unknown as typeof fetch;
      return { calls, fetchFn };
    }
    const save = (fetchFn: typeof fetch, expectedUpdatedAt?: string) =>
      saveNewVersion({
        expectedUpdatedAt,
        config,
        driveId: "drive-1",
        fileId: "f1",
        size: 5,
        body: streamOf([5]),
        fetchFn,
      });

    it("counts the file as changed when neither time is given", async () => {
      const { calls, fetchFn } = untimed({ afterUpload: { size: 9 } });
      await expect(save(fetchFn)).rejects.toMatchObject({ code: "changed" });
      expect(calls).not.toContain("/v2/file/complete");
    });

    it("counts the file as changed when only the start time is missing", async () => {
      const { calls, fetchFn } = untimed({
        afterUpload: { updated_at: "2026-12-27T10:00:00.000Z" },
      });
      await expect(save(fetchFn)).rejects.toMatchObject({ code: "changed" });
      expect(calls).not.toContain("/v2/file/complete");
    });

    it("counts the file as changed when only the time now is missing", async () => {
      const { calls, fetchFn } = untimed({
        startTime: "2026-12-27T10:00:00.000Z",
        afterUpload: {},
      });
      await expect(save(fetchFn)).rejects.toMatchObject({ code: "changed" });
      expect(calls).not.toContain("/v2/file/complete");
    });

    it("answers as saved when the file holds exactly this content", async () => {
      const hash = createHash("sha1")
        .update(new Uint8Array(5).fill(7))
        .digest("hex");
      const { calls, fetchFn } = untimed({
        afterUpload: { content_hash: hash },
      });
      await expect(save(fetchFn)).resolves.toMatchObject({ unchanged: true });
      expect(calls).not.toContain("/v2/file/complete");
    });

    it("answers a repeated save as saved after a lost answer, without a SHA-1 from the drive", async () => {
      let completed = false;
      let lostOnce = true;
      const calls: string[] = [];
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith("https://upload.example.test/"))
            return new Response("", { status: 200 });
          calls.push(url.replace(config.endpoint, ""));
          const body = JSON.parse(String(init?.body));
          if (url.endsWith("/v2/file/get"))
            return Response.json({
              name: "a.docx",
              type: "file",
              size: completed ? 5 : 3,
              updated_at: completed
                ? "2026-12-27T11:00:00.000Z"
                : "2026-12-27T10:00:00.000Z",
            });
          if (url.endsWith("/v2/file/create"))
            return Response.json({
              upload_id: "u1",
              part_info_list: (
                body.part_info_list as { part_number: number }[]
              ).map((p) => ({
                part_number: p.part_number,
                upload_url: `https://upload.example.test/${p.part_number}`,
              })),
            });
          if (url.endsWith("/v2/file/complete") && lostOnce) {
            completed = true;
            lostOnce = false;
            return new Response("gateway", { status: 400 });
          }
          return Response.json({ name: "a.docx", size: 5 });
        },
      ) as unknown as typeof fetch;

      const checked = "2026-12-27T10:00:00.000Z";
      await expect(save(fetchFn, checked)).rejects.toThrow();
      const again = await save(fetchFn, checked);
      expect(again).toMatchObject({ unchanged: true });
      expect(calls.filter((c) => c === "/v2/file/complete")).toHaveLength(1);
    });

    it("does not use the last save when the drive gives a SHA-1 that differs", async () => {
      const marked = untimed({
        startTime: "2026-12-27T10:00:00.000Z",
        afterUpload: { updated_at: "2026-12-27T10:00:00.000Z" },
      });
      await save(marked.fetchFn);
      const { calls, fetchFn } = untimed({
        afterUpload: { size: 5, content_hash: "f".repeat(40) },
      });
      await expect(save(fetchFn)).rejects.toMatchObject({ code: "changed" });
      expect(calls).not.toContain("/v2/file/complete");
    });

    it("does not take another file's content for the same save", async () => {
      let completed = false;
      const fetchFn = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith("https://upload.example.test/"))
            return new Response("", { status: 200 });
          const body = JSON.parse(String(init?.body));
          if (url.endsWith("/v2/file/get"))
            return Response.json({
              name: "a.docx",
              type: "file",
              size: 5,
              updated_at: completed
                ? "2026-12-27T11:00:00.000Z"
                : "2026-12-27T10:00:00.000Z",
            });
          if (url.endsWith("/v2/file/create"))
            return Response.json({
              upload_id: "u1",
              part_info_list: (
                body.part_info_list as { part_number: number }[]
              ).map((p) => ({
                part_number: p.part_number,
                upload_url: `https://upload.example.test/${p.part_number}`,
              })),
            });
          return Response.json({ name: "a.docx", size: 5 });
        },
      ) as unknown as typeof fetch;
      await save(fetchFn);
      completed = true;
      await expect(
        saveNewVersion({
          config,
          driveId: "drive-1",
          fileId: "f1",
          size: 5,
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array(5).fill(1));
              c.close();
            },
          }),
          fetchFn,
          expectedUpdatedAt: "2026-12-27T10:00:00.000Z",
        }),
      ).rejects.toMatchObject({ code: "changed" });
    });
  });
});
