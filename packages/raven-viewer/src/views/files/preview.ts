export const PREVIEW_LIMIT_BYTES = 3 * 1024 * 1024;
export const CHUNK_BYTES = 70_000;

export type PreviewKind = "image" | "pdf" | "text" | null;

export function previewKind(
  mimeType: string | null,
  name: string,
): PreviewKind {
  const mime = (mimeType ?? "").toLowerCase();
  const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^image\/(png|jpe?g|gif|webp)$/.test(mime)) return "image";
  if (["png", "jpg", "jpeg", "gif", "webp"].includes(extension)) return "image";
  if (mime === "application/pdf" || extension === "pdf") return "pdf";
  if (
    mime.startsWith("text/") ||
    ["application/json", "application/xml"].includes(mime) ||
    ["txt", "md", "csv", "json", "xml", "log"].includes(extension)
  )
    return "text";
  return null;
}

export function canPreview(
  kind: PreviewKind,
  size: number | null,
  source: string,
) {
  return (
    kind !== null &&
    source !== "linked" &&
    size !== null &&
    size <= PREVIEW_LIMIT_BYTES
  );
}

export function bytesFromBase64(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function base64FromBytes(bytes: Uint8Array) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x80_00)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x80_00));
  return btoa(binary);
}

export function joinBytes(parts: Uint8Array[]) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const all = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
}
