import { gunzipSync } from "node:zlib";
import { readZipEntries } from "@/utils/mcp/office-text";

/**
 * Lists and opens the files inside zip, tar, tar.gz/.tgz and gzip attachments
 * using only Node's zlib. Nothing is ever written to disk. 7z, rar, bz2 and xz
 * are not supported (they need extra libraries).
 */

export type ArchiveKind = "zip" | "tar" | "tgz" | "gz";
export type ArchiveEntry = { path: string; size: number; read: () => Buffer };

const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 5000;

export function archiveKindFor(
  filename: string,
  mimeType: string,
): ArchiveKind | null {
  const name = filename.toLowerCase();
  const type = mimeType.toLowerCase();
  if (/\.(tar\.gz|tgz)$/.test(name)) return "tgz";
  if (/\.tar$/.test(name) || type === "application/x-tar") return "tar";
  if (
    /\.gz$/.test(name) ||
    type === "application/gzip" ||
    type === "application/x-gzip"
  )
    return "gz";
  if (
    /\.zip$/.test(name) ||
    type === "application/zip" ||
    type === "application/x-zip-compressed"
  )
    return "zip";
  return null;
}

function looksLikeTar(buffer: Buffer) {
  return (
    buffer.length >= 512 && buffer.toString("latin1", 257, 262) === "ustar"
  );
}

function octal(buffer: Buffer, start: number, length: number) {
  const text = buffer
    .toString("latin1", start, start + length)
    .replace(/\0[\s\S]*$/, "")
    .trim();
  return text ? Number.parseInt(text, 8) : 0;
}

function cString(buffer: Buffer, start: number, length: number) {
  return buffer
    .toString("utf8", start, start + length)
    .replace(/\0[\s\S]*$/, "");
}

function paxPath(data: Buffer) {
  for (const line of data.toString("utf8").split("\n")) {
    const match = /^\d+ path=(.*)$/.exec(line);
    if (match) return match[1];
  }
  return;
}

function listTar(buffer: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  let pos = 0;
  let longName: string | undefined;
  while (pos + 512 <= buffer.length && entries.length < MAX_ENTRIES) {
    const header = buffer.subarray(pos, pos + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = cString(header, 345, 155);
    let name = cString(header, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    const dataStart = pos + 512;
    const data = buffer.subarray(dataStart, dataStart + size);
    pos = dataStart + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = cString(data, 0, data.length);
      continue;
    }
    if (type === "x") {
      longName = paxPath(data) ?? longName;
      continue;
    }
    if (type === "g") continue;
    if (longName) {
      name = longName;
      longName = undefined;
    }
    if (type !== "0" && type !== "\0") continue; // regular files only
    if (!name || name.endsWith("/")) continue;
    entries.push({ path: name, size, read: () => Buffer.from(data) });
  }
  return entries;
}

export function listArchive(
  buffer: Buffer,
  kind: ArchiveKind,
  filename: string,
): ArchiveEntry[] {
  if (kind === "zip")
    return [...readZipEntries(buffer)]
      .filter(([name]) => !name.endsWith("/") && !name.startsWith("__MACOSX/"))
      .slice(0, MAX_ENTRIES)
      .map(([path, entry]) => ({ path, size: entry.size, read: entry }));

  const raw =
    kind === "tar"
      ? buffer
      : gunzipSync(buffer, { maxOutputLength: MAX_UNPACKED_BYTES });
  if (kind === "tar" || looksLikeTar(raw)) return listTar(raw);
  // A single gzip-compressed file.
  const name = filename.replace(/\.gz$/i, "") || "file";
  return [{ path: name, size: raw.length, read: () => raw }];
}
