import { deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { loadAttachmentSource } from "@/utils/mcp/attach-draft";
import { readContent } from "@/utils/mcp/read-attachment";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("attachment-lookup-test");

function zipWith(name: string) {
  const nameBuf = Buffer.from(name);
  const data = deflateRawSync(Buffer.from("<x/>"));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04_03_4b_50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(4, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  return Buffer.concat([local, nameBuf, data]);
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const PDF = Buffer.from("%PDF-1.4\n%%EOF");
const CSV = Buffer.from("a,b\n1,2\n");

const files = [
  { filename: "data.csv", mimeType: "text/csv", content: CSV },
  { filename: "doc.pdf", mimeType: "application/pdf", content: PDF },
  {
    filename: "memo.docx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    content: zipWith("word/document.xml"),
  },
  {
    filename: "sheet.xlsx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    content: zipWith("xl/workbook.xml"),
  },
  { filename: "pic.png", mimeType: "image/png", content: PNG },
];

// Gmail gives every attachment a new id on each fetch of the message.
function gmailFake(
  list: { filename: string; mimeType: string; content: Buffer }[],
) {
  let fetches = 0;
  return {
    getAttachment: vi.fn(async (_m: string, id: string) => {
      const file = list[Number(id.split("-").pop())];
      return {
        data: file.content.toString("base64"),
        size: file.content.length,
      };
    }),
    getMessage: vi.fn(async () => {
      fetches++;
      return {
        attachments: list.map((f, i) => ({
          attachmentId: `fresh-${fetches}-${i}`,
          filename: f.filename,
          mimeType: f.mimeType,
          size: f.content.length,
        })),
      };
    }),
  };
}

describe("loadAttachmentSource on a Google message", () => {
  it.each(
    files.map((f, i) => [f.filename, i] as const),
  )("keeps the real name and type when the id changed: %s", async (name, i) => {
    const provider = gmailFake(files);
    const source = await loadAttachmentSource({
      provider,
      fromMessageId: "m1",
      attachmentId: `old-${i}`,
      maxBytes: 1_000_000,
    });
    expect(source.filename).toBe(name);
    expect(source.mimeType).toBe(files[i].mimeType);
  });

  it("read_attachment's reader opens the CSV as text", async () => {
    const provider = gmailFake(files);
    const source = await loadAttachmentSource({
      provider,
      fromMessageId: "m1",
      attachmentId: "old-0",
      maxBytes: 1_000_000,
    });
    const result = await readContent({
      content: source.content,
      filename: source.filename,
      mimeType: source.mimeType,
      maxChars: 20_000,
      depth: 0,
      logger,
    });
    expect(result.readable).toBe(true);
    expect(result.text).toContain("a,b");
  });

  it("still accepts an exact id", async () => {
    const provider = {
      getAttachment: async () => ({
        data: CSV.toString("base64"),
        size: CSV.length,
      }),
      getMessage: async () => ({
        attachments: [
          {
            attachmentId: "x",
            filename: "a.csv",
            mimeType: "text/csv",
            size: 1,
          },
          {
            attachmentId: "y",
            filename: "b.csv",
            mimeType: "text/csv",
            size: CSV.length,
          },
        ],
      }),
    };
    const source = await loadAttachmentSource({
      provider,
      fromMessageId: "m",
      attachmentId: "x",
      maxBytes: 1000,
    });
    expect(source.filename).toBe("a.csv");
  });

  it("takes the type from the extension when the part says octet-stream", async () => {
    const provider = {
      getAttachment: async () => ({
        data: CSV.toString("base64"),
        size: CSV.length,
      }),
      getMessage: async () => ({
        attachments: [
          {
            attachmentId: "new",
            filename: "report.csv",
            mimeType: "application/octet-stream",
            size: CSV.length,
          },
        ],
      }),
    };
    const source = await loadAttachmentSource({
      provider,
      fromMessageId: "m",
      attachmentId: "old",
      maxBytes: 1000,
    });
    expect(source).toMatchObject({
      filename: "report.csv",
      mimeType: "text/csv",
    });
  });

  it("takes the type from the bytes when there is no name", async () => {
    const provider = {
      getAttachment: async () => ({
        data: PDF.toString("base64"),
        size: PDF.length,
      }),
      getMessage: async () => ({ attachments: [] }),
    };
    const source = await loadAttachmentSource({
      provider,
      fromMessageId: "m",
      attachmentId: "old",
      maxBytes: 1000,
    });
    expect(source).toMatchObject({
      filename: "attachment",
      mimeType: "application/pdf",
    });
  });

  it("stays octet-stream for unknown bytes", async () => {
    const provider = {
      getAttachment: async () => ({ data: "AAEC", size: 3 }),
    };
    const source = await loadAttachmentSource({
      provider,
      fromMessageId: "m",
      attachmentId: "a",
      maxBytes: 1000,
    });
    expect(source.mimeType).toBe("application/octet-stream");
  });

  it("Microsoft ids are stable and match exactly", async () => {
    const provider = {
      getAttachment: async () => ({
        data: PDF.toString("base64"),
        size: PDF.length,
      }),
      getMessage: async () => ({
        attachments: [
          {
            attachmentId: "AAMk=",
            filename: "q.pdf",
            mimeType: "application/octet-stream",
            size: PDF.length,
          },
        ],
      }),
    };
    const source = await loadAttachmentSource({
      provider,
      fromMessageId: "m",
      attachmentId: "AAMk=",
      maxBytes: 1000,
    });
    expect(source).toMatchObject({
      filename: "q.pdf",
      mimeType: "application/pdf",
    });
  });
});
