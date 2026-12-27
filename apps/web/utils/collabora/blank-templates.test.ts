import { crc32, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { BLANK_TEMPLATES_BASE64 } from "./blank-templates";

const REQUIRED_PARTS = {
  docx: ["[Content_Types].xml", "_rels/.rels", "word/document.xml"],
  xlsx: [
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
    "xl/_rels/workbook.xml.rels",
    "xl/worksheets/sheet1.xml",
  ],
  pptx: [
    "[Content_Types].xml",
    "_rels/.rels",
    "ppt/presentation.xml",
    "ppt/_rels/presentation.xml.rels",
    "ppt/slideMasters/slideMaster1.xml",
    "ppt/slideLayouts/slideLayout1.xml",
    "ppt/slides/slide1.xml",
    "ppt/theme/theme1.xml",
  ],
} as const;

const MAIN_PART = {
  docx: "/word/document.xml",
  xlsx: "/xl/workbook.xml",
  pptx: "/ppt/presentation.xml",
} as const;

describe("blank templates", () => {
  for (const kind of ["docx", "xlsx", "pptx"] as const) {
    describe(kind, () => {
      const open = () =>
        unzip(Buffer.from(BLANK_TEMPLATES_BASE64[kind], "base64"));

      it("holds every required part, each with the checksum its entry states", () => {
        const parts = open();
        for (const name of REQUIRED_PARTS[kind])
          expect(parts.has(name), name).toBe(true);
      });

      it("has well-formed parts that open with an XML declaration", () => {
        const parts = open();
        for (const [name, content] of parts) {
          expect(content.startsWith("<?xml"), name).toBe(true);
          expect(tagsBalance(content), name).toBe(true);
        }
      });

      it("names its main part in the content types and the root relationships", () => {
        const parts = open();
        const types = parts.get("[Content_Types].xml")!;
        const root = parts.get("_rels/.rels")!;
        expect(types).toContain(`PartName="${MAIN_PART[kind]}"`);
        expect(root).toContain(`Target="${MAIN_PART[kind].slice(1)}"`);
      });

      it("only points at parts that exist", () => {
        const parts = open();
        for (const [name, content] of parts) {
          if (!name.endsWith(".rels")) continue;
          const folder = name.replace(/_rels\/[^/]*$/, "");
          for (const [, target] of content.matchAll(/Target="([^"]+)"/g)) {
            expect(
              parts.has(resolve(folder, target)),
              `${name} -> ${target}`,
            ).toBe(true);
          }
        }
      });
    });
  }
});

function resolve(folder: string, target: string) {
  const out = folder.split("/").filter(Boolean);
  for (const piece of target.split("/")) {
    if (piece === "..") out.pop();
    else out.push(piece);
  }
  return out.join("/");
}

function tagsBalance(xml: string) {
  const stack: string[] = [];
  for (const [tag, closing, name, selfClosing] of xml
    .matchAll(/<(\/?)([\w:.-]+)[^>]*?(\/?)>/g)
    .map((m) => [m[0], m[1], m[2], m[3]] as const)) {
    if (tag.startsWith("<?")) continue;
    if (selfClosing) continue;
    if (closing) {
      if (stack.pop() !== name) return false;
    } else stack.push(name);
  }
  return stack.length === 0;
}

function unzip(zip: Buffer) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThan(-1);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02_01_4b_50);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + size);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    expect(crc32(data) >>> 0, `${name} checksum`).toBe(crc);
    out.set(name, data.toString("utf8"));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}
