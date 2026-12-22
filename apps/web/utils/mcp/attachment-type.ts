const OCTET = "application/octet-stream";

const EXTENSION_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  json: "application/json",
  md: "text/markdown",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  ics: "text/calendar",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  zip: "application/zip",
};

/** Keeps a real type; otherwise tries the extension, then the leading bytes. */
export function resolveMimeType({
  filename,
  mimeType,
  content,
}: {
  filename: string;
  mimeType?: string;
  content: Buffer;
}) {
  const given = mimeType?.trim().toLowerCase();
  if (given && given !== OCTET) return given;
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return (
    (filename.includes(".") ? EXTENSION_TYPES[ext] : undefined) ??
    sniffMimeType(content) ??
    OCTET
  );
}

function sniffMimeType(content: Buffer) {
  if (content.subarray(0, 4).toString("latin1") === "%PDF")
    return EXTENSION_TYPES.pdf;
  if (
    content.length >= 8 &&
    content
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return EXTENSION_TYPES.png;
  if (content.subarray(0, 2).toString("latin1") === "PK") {
    const text = content.toString("latin1");
    if (text.includes("word/document.xml")) return EXTENSION_TYPES.docx;
    if (text.includes("xl/workbook.xml")) return EXTENSION_TYPES.xlsx;
    if (text.includes("ppt/presentation.xml")) return EXTENSION_TYPES.pptx;
    return EXTENSION_TYPES.zip;
  }
  return;
}
