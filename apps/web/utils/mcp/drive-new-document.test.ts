import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRedis } from "@/utils/__mocks__/memory-redis";
import { createScopedLogger } from "@/utils/logger";
import { createBlankDriveDocument } from "./drive-new-document";

const h = vi.hoisted(() => ({
  on: true,
  memory: null as unknown,
  uploads: [] as Buffer[],
  created: [] as Record<string, unknown>[],
}));
vi.mock("@/utils/redis", () => ({
  get redis() {
    return h.memory;
  },
}));
vi.mock("@/utils/collabora/config", () => ({
  getCollaboraConfig: () =>
    h.on
      ? { publicUrl: "https://e.test", internalUrl: "https://e.test" }
      : null,
}));
vi.mock("@/utils/mcp/drive-folders", () => ({
  resolveDriveSpace: async () => ({
    driveId: "drive-1",
    driveConfig: {
      domainId: "d",
      apiKey: "k",
      parentFileId: "root",
      endpoint: "https://drive.example.test",
      shareBaseUrl: "https://s/",
    },
    fetchFn: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://upload.example.test")) {
        h.uploads.push(Buffer.from(init!.body as Uint8Array));
        return new Response("");
      }
      const body = JSON.parse(String(init!.body));
      if (url.endsWith("/v2/file/create")) {
        h.created.push(body);
        return Response.json({
          file_id: "new-1",
          upload_id: "u",
          part_info_list: [
            { part_number: 1, upload_url: "https://upload.example.test/1" },
          ],
        });
      }
      return Response.json({ name: body.name ?? "x", size: 1 });
    },
  }),
}));

const logger = createScopedLogger("test");

describe("createBlankDriveDocument", () => {
  beforeEach(() => {
    h.on = true;
    h.uploads = [];
    h.created = [];
    h.memory = createMemoryRedis();
  });

  it.each([
    ["document", "Untitled document.docx", "word/document.xml"],
    ["spreadsheet", "Untitled spreadsheet.xlsx", "xl/workbook.xml"],
    ["presentation", "Untitled presentation.pptx", "ppt/presentation.xml"],
  ] as const)("makes an empty %s in the open folder", async (kind, name, part) => {
    const result = await createBlankDriveDocument({
      userId: "u1",
      kind,
      parentFolderId: "folder-1",
      logger,
    });
    expect(result.fileId).toBe("new-1");
    expect(h.created[0]).toMatchObject({
      name,
      parent_file_id: "folder-1",
      drive_id: "drive-1",
    });
    expect(h.uploads[0].subarray(0, 2).toString()).toBe("PK");
    expect(h.uploads[0].includes(Buffer.from(part))).toBe(true);
  });

  it("does nothing without the editor", async () => {
    h.on = false;
    await expect(
      createBlankDriveDocument({ userId: "u1", kind: "document", logger }),
    ).rejects.toThrow();
    expect(h.created).toHaveLength(0);
  });
});
