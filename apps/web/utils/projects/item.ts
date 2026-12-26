import prisma from "@/utils/prisma";
import { openCopy, personNames } from "@/utils/projects/read";
import { ProjectUnavailableError } from "@/utils/projects/access";
import type { Person } from "@/utils/projects/content";

const INLINE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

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
  const { row, copy } = await openCopy(userId, projectId, shareId);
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
  const children = await prisma.projectItem.findMany({
    where: {
      projectId,
      personId: row.personId,
      connectionId: row.connectionId,
      itemId: { startsWith: `${row.itemId}/file/` },
      state: "ready",
      hiddenAt: null,
      shareId: { not: null },
    },
    select: { shareId: true, title: true, size: true },
  });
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

// The bytes of one stored file, in the rows they were stored in.
export async function readFileBytes(
  userId: string,
  projectId: string,
  shareId: string,
) {
  const { copy } = await openCopy(userId, projectId, shareId);
  if (copy.kind !== "file") throw new ProjectUnavailableError();
  const meta = copy.meta as { name?: string; mime?: string };
  const parts = await prisma.projectCopyPart.findMany({
    where: { shareId, kind: "file" },
    orderBy: { seq: "asc" },
  });
  return {
    name: meta.name ?? "file",
    mime: meta.mime ?? "application/octet-stream",
    data: Buffer.concat(parts.map((p) => Buffer.from(p.data))),
  };
}

async function withInlinePictures(html: string, shareId: string) {
  if (!/cid:/i.test(html)) return html;
  const parts = await prisma.projectCopyPart.findMany({
    where: { shareId, kind: "inline" },
  });
  const byCid = new Map(parts.map((p) => [p.name, p]));
  return html.replace(/cid:([^"'\s>)]+)/gi, (whole, raw: string) => {
    const part = byCid.get(safeDecode(raw));
    if (!part?.mime?.startsWith("image/")) return whole;
    if (part.data.length > INLINE_IMAGE_MAX_BYTES) return whole;
    if (!/^image\/(png|jpe?g|gif|webp)$/i.test(part.mime)) return whole;
    return `data:${part.mime};base64,${Buffer.from(part.data).toString("base64")}`;
  });
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
