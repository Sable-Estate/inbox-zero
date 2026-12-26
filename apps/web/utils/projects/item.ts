import prisma from "@/utils/prisma";
import { openCopy, personNames } from "@/utils/projects/read";
import { ProjectUnavailableError } from "@/utils/projects/access";
import type { Person } from "@/utils/projects/content";

const INLINE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const INLINE_TOTAL_MAX_CHARS = 20 * 1024 * 1024;

export type ProjectItemDetail =
  | {
      kind: "email";
      title: string;
      sentAt: string | null;
      sharedBy: string;
      from: Person[];
      to: Person[];
      cc: Person[];
      html: string | null;
      text: string | null;
      attachments: { id: string; name: string; size: number | null }[];
    }
  | {
      kind: "file";
      title: string;
      sentAt: string | null;
      sharedBy: string;
      mime: string;
      size: number;
    };

// An item opened inside the project, from the stored copy: never from the
// sharer's mailbox. Pictures that belong to the mail are put into the html
// from the copy itself.
export async function readItemDetail(
  userId: string,
  projectId: string,
  shareId: string,
): Promise<ProjectItemDetail> {
  const { row, copy, visibleRows } = await openCopy(userId, projectId, shareId);
  const names = await personNames([row.personId]);
  const sharedBy = names.get(row.personId) ?? "Former colleague";
  const meta = copy.meta as Record<string, unknown>;
  if (copy.kind === "file") {
    return {
      kind: "file",
      title: String(meta.name ?? row.title ?? ""),
      sentAt: row.createdAt.toISOString(),
      sharedBy,
      mime: String(meta.mime ?? "application/octet-stream"),
      size: Number(meta.size ?? 0),
    };
  }
  // Only attachments the engine still lists and that are ready here.
  const children = visibleRows.filter(
    (r) =>
      r.state === "ready" &&
      r.personId === row.personId &&
      r.connectionId === row.connectionId &&
      r.itemId.startsWith(`${row.itemId}/file/`),
  );
  return {
    kind: "email",
    title: String(meta.subject ?? ""),
    sentAt: typeof meta.date === "string" ? meta.date : null,
    sharedBy,
    from: (meta.from as Person[]) ?? [],
    to: (meta.to as Person[]) ?? [],
    cc: (meta.cc as Person[]) ?? [],
    html: copy.html ? await withInlinePictures(copy.html, shareId) : null,
    text: copy.text,
    attachments: children.map((c) => ({
      id: c.shareId as string,
      name: c.title ?? "",
      size: c.size === null ? null : Number(c.size),
    })),
  };
}

// The bytes of one stored file, streamed in the rows they were stored in: the
// answer starts with the first row and never holds the whole file.
export async function readFileBytes(
  userId: string,
  projectId: string,
  shareId: string,
) {
  const { copy } = await openCopy(userId, projectId, shareId);
  if (copy.kind !== "file") throw new ProjectUnavailableError();
  const meta = copy.meta as { name?: string; mime?: string; size?: number };
  const first = await nextPart(shareId, -1);
  if (!first && meta.size) throw new ProjectUnavailableError();
  let current = first;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!current) {
        // The copy went while it was being sent: a short file is an error,
        // never an end.
        if (sent !== Number(meta.size ?? 0))
          return controller.error(new Error("The copy is no longer there"));
        return controller.close();
      }
      sent += current.data.length;
      controller.enqueue(new Uint8Array(current.data));
      current = await nextPart(shareId, current.seq);
    },
  });
  return {
    name: meta.name ?? "file",
    mime: meta.mime ?? "application/octet-stream",
    size: Number(meta.size ?? 0),
    stream,
  };
}

function nextPart(shareId: string, after: number) {
  return prisma.projectCopyPart.findFirst({
    where: { shareId, kind: "file", seq: { gt: after } },
    orderBy: { seq: "asc" },
  });
}

// The pictures of one email together stay under a fixed size, however often
// a mail names them.
async function withInlinePictures(html: string, shareId: string) {
  if (!/cid:/i.test(html)) return html;
  const parts = await prisma.projectCopyPart.findMany({
    where: { shareId, kind: "inline" },
  });
  const byCid = new Map(parts.map((p) => [p.name, p]));
  const uris = new Map<string, string | null>();
  let total = 0;
  return html.replace(/cid:([^"'\s>)]+)/gi, (whole, raw: string) => {
    const cid = safeDecode(raw);
    if (!uris.has(cid)) {
      const part = byCid.get(cid);
      const allowed =
        part?.mime &&
        /^image\/(png|jpe?g|gif|webp)$/i.test(part.mime) &&
        part.data.length <= INLINE_IMAGE_MAX_BYTES;
      uris.set(
        cid,
        allowed
          ? `data:${part.mime};base64,${Buffer.from(part.data).toString("base64")}`
          : null,
      );
    }
    const uri = uris.get(cid);
    if (!uri || total + uri.length > INLINE_TOTAL_MAX_CHARS) return whole;
    total += uri.length;
    return uri;
  });
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
