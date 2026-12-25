import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { extractionTypeFor } from "@/utils/mcp/read-attachment";
import { extractPptxText, extractXlsxText } from "@/utils/mcp/office-text";

function zip(files: Record<string, string>) {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text));
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04_03_4b_50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(text), 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02_01_4b_50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(Buffer.byteLength(text), 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

describe("extractionTypeFor", () => {
  it("opens PDF, Word, Excel, PowerPoint, text and pictures, even when Outlook says octet-stream", () => {
    const octet = "application/octet-stream";
    expect(extractionTypeFor("a.pdf", octet)).toBe("application/pdf");
    expect(extractionTypeFor("a.DOCX", octet)).toContain("wordprocessingml");
    expect(extractionTypeFor("a.xlsx", octet)).toContain("spreadsheetml");
    expect(extractionTypeFor("a.pptx", octet)).toContain("presentationml");
    expect(extractionTypeFor("a.csv", octet)).toBe("text/plain");
    expect(extractionTypeFor("a.JPG", octet)).toBe("image/jpeg");
    expect(extractionTypeFor("a.png", "image/png")).toBe("image/png");
    expect(extractionTypeFor("a", "text/html")).toBe("text/plain");
  });
  it("says no to what it cannot open", () => {
    expect(extractionTypeFor("a.zip", "application/zip")).toBeNull();
    expect(extractionTypeFor("a.xls", "application/vnd.ms-excel")).toBeNull();
  });
});

describe("office text", () => {
  it("reads sheets with shared strings, numbers and gaps", () => {
    const file = zip({
      "xl/workbook.xml":
        '<workbook><sheets><sheet name="Sales" sheetId="1"/></sheets></workbook>',
      "xl/sharedStrings.xml":
        "<sst><si><t>Item</t></si><si><t>Qty &amp; more</t></si></sst>",
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Shirt</t></is></c><c r="B2"><v>12</v></c></row></sheetData></worksheet>',
    });
    const { text, truncated } = extractXlsxText(file, 10_000);
    expect(truncated).toBe(false);
    expect(text).toBe("## Sheet: Sales\nItem\t\tQty & more\nShirt\t12");
  });

  it("reads slide text in order", () => {
    const file = zip({
      "ppt/slides/slide2.xml": "<p><a:t>Two</a:t></p>",
      "ppt/slides/slide1.xml": "<p><a:t>One</a:t><a:t>Hello</a:t></p>",
    });
    expect(extractPptxText(file, 10_000).text).toBe(
      "## Slide 1\nOne\nHello\n\n## Slide 2\nTwo",
    );
  });

  it("stops at the character limit", () => {
    const rows = Array.from(
      { length: 200 },
      (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`,
    ).join("");
    const file = zip({
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
    });
    expect(extractXlsxText(file, 100).truncated).toBe(true);
  });
});
