import { inflateRawSync } from "node:zlib";

/**
 * Minimal readers for Excel (.xlsx) and PowerPoint (.pptx) files, using only
 * Node's zlib: both are zip files of XML. Output is plain text for an AI to read.
 */

const MAX_ENTRY_BYTES = 50 * 1024 * 1024;

export function readZipEntries(buffer: Buffer) {
  const entries = new Map<string, (() => Buffer) & { size: number }>();
  let eocd = -1;
  for (
    let i = buffer.length - 22;
    i >= Math.max(0, buffer.length - 65_557);
    i--
  ) {
    if (buffer.readUInt32LE(i) === 0x06_05_4b_50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("This is not a valid Office file.");
  const count = buffer.readUInt16LE(eocd + 10);
  let pos = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(pos) !== 0x02_01_4b_50) break;
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const size = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.toString("utf8", pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw new Error("This zip file is password protected.");
    if (compressedSize === 0xff_ff_ff_ff || size === 0xff_ff_ff_ff)
      throw new Error(
        "This zip file is too large or uses an unsupported format.",
      );
    const reader = () => {
      if (size > MAX_ENTRY_BYTES)
        throw new Error("A part of the file is too large.");
      const dataStart =
        localOffset +
        30 +
        buffer.readUInt16LE(localOffset + 26) +
        buffer.readUInt16LE(localOffset + 28);
      const raw = buffer.subarray(dataStart, dataStart + compressedSize);
      return method === 0
        ? raw
        : inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
    };
    entries.set(name, Object.assign(reader, { size }));
  }
  return entries;
}

function decodeXml(text: string) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

function textRuns(xml: string, tag: string) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  return [...xml.matchAll(re)].map((m) => decodeXml(m[1]));
}

function columnIndex(ref: string) {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function extractXlsxText(buffer: Buffer, maxChars: number) {
  const zip = readZipEntries(buffer);
  const read = (name: string) => zip.get(name)?.().toString("utf8") ?? "";

  const shared = textRuns(read("xl/sharedStrings.xml"), "si").map((si) =>
    textRuns(si, "t").join(""),
  );
  const sheetNames = [
    ...read("xl/workbook.xml").matchAll(/<sheet\s[^>]*?name="([^"]*)"/g),
  ].map((m) => decodeXml(m[1]));
  const sheetFiles = [...zip.keys()]
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));

  const out: string[] = [];
  let length = 0;
  let truncated = false;
  for (const [index, file] of sheetFiles.entries()) {
    const header = `## Sheet: ${sheetNames[index] ?? `Sheet${index + 1}`}`;
    out.push(header);
    length += header.length;
    const xml = read(file);
    for (const rowMatch of xml.matchAll(/<row\s[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cell of rowMatch[1].matchAll(
        /<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
      )) {
        const attrs = cell[1];
        const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? "A1";
        const type = /t="(\w+)"/.exec(attrs)?.[1];
        const body = cell[2] ?? "";
        let value = "";
        if (type === "s")
          value = shared[Number(/<v>(\d+)<\/v>/.exec(body)?.[1])] ?? "";
        else if (type === "inlineStr") value = textRuns(body, "t").join("");
        else value = decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "");
        cells[columnIndex(ref)] = value;
      }
      const line = Array.from(cells, (c) => c ?? "").join("\t");
      if (!line.trim()) continue;
      length += line.length + 1;
      if (length > maxChars) {
        truncated = true;
        break;
      }
      out.push(line);
    }
    if (truncated) break;
  }
  return { text: out.join("\n"), truncated };
}

export function extractPptxText(buffer: Buffer, maxChars: number) {
  const zip = readZipEntries(buffer);
  const slides = [...zip.keys()]
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));
  const out: string[] = [];
  let length = 0;
  let truncated = false;
  for (const [index, file] of slides.entries()) {
    const xml = zip.get(file)!().toString("utf8");
    const block = `## Slide ${index + 1}\n${textRuns(xml, "a:t").join("\n")}`;
    length += block.length;
    if (length > maxChars) {
      truncated = true;
      break;
    }
    out.push(block);
  }
  return { text: out.join("\n\n"), truncated };
}
