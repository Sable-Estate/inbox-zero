import { deflateRawSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { archiveKindFor, listArchive } from "@/utils/mcp/archive";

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

function tar(files: Record<string, string>) {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write(name, 0, "utf8");
    header.write(
      `${Buffer.byteLength(text).toString(8).padStart(11, "0")}\0`,
      124,
    );
    header.write("0", 156);
    header.write("ustar", 257);
    blocks.push(header);
    const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
    body.write(text);
    blocks.push(body);
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const read = (e: { read: () => Buffer }) => e.read().toString();

describe("archives", () => {
  it("recognises the formats", () => {
    expect(archiveKindFor("a.zip", "application/octet-stream")).toBe("zip");
    expect(archiveKindFor("a.tar.gz", "application/gzip")).toBe("tgz");
    expect(archiveKindFor("a.tgz", "x")).toBe("tgz");
    expect(archiveKindFor("a.tar", "x")).toBe("tar");
    expect(archiveKindFor("a.csv.gz", "x")).toBe("gz");
    expect(archiveKindFor("a.7z", "application/x-7z-compressed")).toBeNull();
  });

  it("lists and reads zip files, skipping folders", () => {
    const entries = listArchive(
      zip({ "docs/": "", "docs/a.txt": "hello", "b.csv": "x,y" }),
      "zip",
      "a.zip",
    );
    expect(entries.map((e) => [e.path, e.size])).toEqual([
      ["docs/a.txt", 5],
      ["b.csv", 3],
    ]);
    expect(read(entries[0])).toBe("hello");
  });

  it("lists and reads tar and tar.gz files", () => {
    const data = tar({ "one.txt": "first", "dir/two.txt": "second" });
    for (const [buf, kind] of [
      [data, "tar"],
      [gzipSync(data), "tgz"],
      [gzipSync(data), "gz"],
    ] as const) {
      const entries = listArchive(buf, kind, "x");
      expect(entries.map((e) => e.path)).toEqual(["one.txt", "dir/two.txt"]);
      expect(read(entries[1])).toBe("second");
    }
  });

  it("drops a tar header field after a zero byte, including line breaks", () => {
    const data = tar({ "placeholder.txt": "content" });
    data.write("first.txt\0\nignored.txt", 0, "latin1");

    const entries = listArchive(data, "tar", "archive.tar");

    expect(entries.map((entry) => entry.path)).toEqual(["first.txt"]);
  });

  it("reads a single gzip file", () => {
    const entries = listArchive(
      gzipSync(Buffer.from("a,b")),
      "gz",
      "data.csv.gz",
    );
    expect(entries.map((e) => e.path)).toEqual(["data.csv"]);
    expect(read(entries[0])).toBe("a,b");
  });

  it("refuses a password-protected zip", () => {
    const file = zip({ "a.txt": "x" });
    const centralStart = file.readUInt32LE(file.length - 22 + 16);
    file.writeUInt16LE(1, centralStart + 8);
    expect(() => listArchive(file, "zip", "a.zip")).toThrow("password");
  });
});
