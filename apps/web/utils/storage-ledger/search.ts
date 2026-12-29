import { z } from "zod";
import prisma from "@/utils/prisma";
import { taggedFileKeys } from "@/utils/engine/tags/tagged-files";
import type { Prisma, StorageFile } from "@/generated/prisma/client";
import { STORAGE_SOURCE_LABELS } from "@/app/(app)/[emailAccountId]/storage/file-list";
import { sourceWithSpace } from "@/utils/storage-ledger/space-label";
import {
  storageSpaceLabel,
  teamSpaceAccessWhere,
} from "@/utils/storage-ledger/space-access";

export const storageSourceLabels = {
  raven_drive: "Raven Drive",
  google: "Google Drive",
  microsoft: "OneDrive",
  dropbox: "Dropbox",
  box: "Box",
} as const;

export const storageSearchSchema = z.object({
  query: z.string().trim().max(200).optional(),
  type: z
    .enum(["document", "spreadsheet", "presentation", "image", "pdf", "other"])
    .optional(),
  source: z
    .enum(["raven_drive", "google", "microsoft", "dropbox", "box"])
    .optional(),
  modifiedFrom: z.coerce.date().optional(),
  modifiedTo: z.coerce.date().optional(),
  senderEmail: z.string().trim().max(320).optional(),
  folder: z.string().trim().max(500).optional(),
  /** An engine tag id; only files that carry it. */
  tag: z.string().trim().min(1).max(128).optional(),
  // "" pins the person's own files; a space id pins that team space / Shared Drive.
  space: z.string().max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(128).optional(),
});

export type StorageSearchFilters = z.infer<typeof storageSearchSchema>;

const mimeFragments: Record<
  Exclude<StorageSearchFilters["type"], undefined | "other">,
  string[]
> = {
  pdf: ["pdf"],
  image: ["image/"],
  spreadsheet: ["spreadsheet", "excel", "csv"],
  presentation: ["presentation", "powerpoint"],
  document: ["wordprocessing", "msword", "document", "text/"],
};

/** Always scoped to mailboxes the user owns; there is no way to widen it. */
export async function searchStorageFiles({
  userId,
  emailAccountId,
  emailAccountIds,
  filters,
  signal,
  withSources = false,
  withSenders = false,
}: {
  userId: string;
  emailAccountId?: string;
  emailAccountIds?: string[];
  filters: StorageSearchFilters;
  signal?: AbortSignal;
  /** Also return the drives that have files, for the Files screen picker. */
  withSources?: boolean;
  /** Also return the sender name of the email each file came with. */
  withSenders?: boolean;
}) {
  signal?.throwIfAborted();
  const senderMessageIds = filters.senderEmail
    ? await findMessageIdsFromSender({
        userId,
        emailAccountId,
        emailAccountIds,
        filters,
      })
    : undefined;
  signal?.throwIfAborted();
  // Never an unfiltered list: a failing engine fails the search.
  const taggedFiles = filters.tag
    ? await taggedFileKeys(userId, filters.tag)
    : undefined;
  const scope = buildEmailAccountScope({
    userId,
    emailAccountId,
    emailAccountIds,
  });
  const access = await teamSpaceAccessWhere(scope);
  signal?.throwIfAborted();
  const where = buildWhere({
    userId,
    emailAccountId,
    emailAccountIds,
    filters,
    senderMessageIds,
    taggedFiles,
    access,
  });
  const rows = await prisma.storageFile.findMany({
    where,
    orderBy: [{ providerModifiedAt: "desc" }, { id: "asc" }],
    take: filters.limit + 1,
    ...(filters.cursor && { cursor: { id: filters.cursor }, skip: 1 }),
  });
  const hasMore = rows.length > filters.limit;
  const page = hasMore ? rows.slice(0, filters.limit) : rows;
  const senders = withSenders
    ? await findSenderNames({ userId, rows: page })
    : undefined;
  return {
    files: page.map((row) => ({
      ...storageFileToSearchFile(row),
      sourceSenderName:
        senders && row.sourceMessageId
          ? (senders.get(`${row.emailAccountId}:${row.sourceMessageId}`) ??
            null)
          : null,
    })),
    nextCursor: hasMore ? page[page.length - 1]?.id : undefined,
    sources: withSources
      ? await listSourcesWithFiles({ userId, emailAccountId, emailAccountIds })
      : [],
  };
}

/** The ledger row as a search file, shared by live search and the index. */
export function storageFileToSearchFile(row: StorageFile) {
  return {
    id: row.id,
    emailAccountId: row.emailAccountId,
    name: row.name,
    source: row.source,
    sourceLabel:
      storageSourceLabels[row.source as keyof typeof storageSourceLabels] ??
      row.source,
    spaceId: row.spaceId,
    spaceName: storageSpaceLabel(row.source, row.spaceId, row.spaceName),
    mimeType: row.mimeType,
    folder: row.folderPath,
    sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
    modifiedAt: row.providerModifiedAt,
    link: row.webUrl,
    // Raven Drive files have no address of their own; this route asks the
    // file's space for a short-lived one.
    openUrl:
      row.webUrl ??
      (row.source === "raven_drive"
        ? `/api/user/storage/open?id=${encodeURIComponent(row.id)}`
        : null),
    sourceMessageId: row.sourceMessageId,
    fileId: row.fileId,
    owner: row.ownerEmail,
  };
}

/** Sender display names for the page's email-sourced files, in one query. */
async function findSenderNames({
  userId,
  rows,
}: {
  userId: string;
  rows: { emailAccountId: string; sourceMessageId: string | null }[];
}) {
  const sourced = rows.filter((row) => row.sourceMessageId);
  const names = new Map<string, string>();
  if (!sourced.length) return names;
  const messages = await prisma.emailMessage.findMany({
    where: {
      emailAccount: { userId },
      OR: sourced.map((row) => ({
        emailAccountId: row.emailAccountId,
        messageId: row.sourceMessageId as string,
      })),
    },
    select: {
      emailAccountId: true,
      messageId: true,
      fromName: true,
      from: true,
    },
  });
  for (const message of messages) {
    names.set(
      `${message.emailAccountId}:${message.messageId}`,
      message.fromName || message.from,
    );
  }
  return names;
}

/** The drives that have at least one file in the mailbox scope, in label order. */
async function listSourcesWithFiles({
  userId,
  emailAccountId,
  emailAccountIds,
}: {
  userId: string;
  emailAccountId?: string;
  emailAccountIds?: string[];
}) {
  const groups = await prisma.storageFile.groupBy({
    by: ["source"],
    where: {
      deletedAt: null,
      emailAccount: buildEmailAccountScope({
        userId,
        emailAccountId,
        emailAccountIds,
      }),
      AND: [
        await teamSpaceAccessWhere(
          buildEmailAccountScope({ userId, emailAccountId, emailAccountIds }),
        ),
      ],
    },
  });
  const order = Object.keys(STORAGE_SOURCE_LABELS);
  return groups
    .map((group) => group.source)
    .sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

function buildWhere({
  userId,
  emailAccountId,
  emailAccountIds,
  filters,
  senderMessageIds,
  taggedFiles,
  access,
}: {
  userId: string;
  emailAccountId?: string;
  emailAccountIds?: string[];
  filters: StorageSearchFilters;
  senderMessageIds?: string[];
  taggedFiles?: { connectionKey: string; fileIds: string[] }[];
  access: Prisma.StorageFileWhereInput;
}): Prisma.StorageFileWhereInput {
  const and: Prisma.StorageFileWhereInput[] = [access];
  if (filters.query)
    and.push({ name: { contains: filters.query, mode: "insensitive" } });
  if (filters.source) and.push({ source: filters.source });
  if (filters.modifiedFrom)
    and.push({ providerModifiedAt: { gte: filters.modifiedFrom } });
  if (filters.modifiedTo)
    and.push({ providerModifiedAt: { lte: filters.modifiedTo } });
  if (filters.type) and.push(typeFilter(filters.type));
  if (filters.folder) and.push({ folderPath: filters.folder });
  if (filters.space !== undefined)
    and.push({ spaceId: filters.space === "" ? null : filters.space });
  if (senderMessageIds) and.push({ sourceMessageId: { in: senderMessageIds } });
  if (taggedFiles)
    and.push({
      OR: taggedFiles.map((t) => ({
        connectionKey: t.connectionKey,
        fileId: { in: t.fileIds },
      })),
    });
  return {
    deletedAt: null,
    emailAccount: buildEmailAccountScope({
      userId,
      emailAccountId,
      emailAccountIds,
    }),
    AND: and,
  };
}

function typeFilter(
  type: NonNullable<StorageSearchFilters["type"]>,
): Prisma.StorageFileWhereInput {
  if (type === "other")
    return {
      NOT: Object.values(mimeFragments)
        .flat()
        .map((fragment) => ({
          mimeType: { contains: fragment, mode: "insensitive" as const },
        })),
    };
  return {
    OR: mimeFragments[type].map((fragment) => ({
      mimeType: { contains: fragment, mode: "insensitive" as const },
    })),
  };
}

// The sender is not copied into the ledger; it is read from the mailbox's own
// message records through the file's sourceMessageId.
async function findMessageIdsFromSender({
  userId,
  emailAccountId,
  emailAccountIds,
  filters,
}: {
  userId: string;
  emailAccountId?: string;
  emailAccountIds?: string[];
  filters: StorageSearchFilters;
}) {
  const messages = await prisma.emailMessage.findMany({
    where: {
      emailAccount: buildEmailAccountScope({
        userId,
        emailAccountId,
        emailAccountIds,
      }),
      from: { contains: filters.senderEmail, mode: "insensitive" },
    },
    select: { messageId: true },
    take: 5000,
  });
  return messages.map((message) => message.messageId);
}

function buildEmailAccountScope({
  userId,
  emailAccountId,
  emailAccountIds,
}: {
  userId: string;
  emailAccountId?: string;
  emailAccountIds?: string[];
}): Prisma.EmailAccountWhereInput {
  if (emailAccountId && emailAccountIds) {
    return emailAccountIds.includes(emailAccountId)
      ? { userId, id: emailAccountId }
      : { userId, id: { in: [] } };
  }
  if (emailAccountId) return { userId, id: emailAccountId };
  if (emailAccountIds) return { userId, id: { in: emailAccountIds } };
  return { userId };
}

export function storageFilesToCsv(
  files: Awaited<ReturnType<typeof searchStorageFiles>>["files"],
) {
  const header = [
    "Name",
    "Source",
    "Folder",
    "Type",
    "Size (bytes)",
    "Modified",
    "Link",
  ];
  const rows = dedupeStorageFiles(files).map((file) => [
    file.name,
    sourceWithSpace(file),
    file.folder ?? "",
    file.mimeType ?? "",
    file.sizeBytes ?? "",
    file.modifiedAt?.toISOString() ?? "",
    file.link ?? "",
  ]);
  return [header, ...rows]
    .map((row) => row.map(csvCell).join(","))
    .join("\r\n");
}

// Leading = + - @ are prefixed so spreadsheets do not run a file name as a formula.
function csvCell(value: string | number) {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One file shown once: the same file reached through two mailboxes has two rows. */
export function dedupeStorageFiles<
  T extends { source: string; fileId: string },
>(files: T[]): T[] {
  const seen = new Set<string>();
  return files.filter((file) => {
    const key = `${file.source}:${file.fileId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
