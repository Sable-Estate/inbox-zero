import { z } from "zod";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  getPdsConfig,
  pdsCall,
  resolvePdsDriveId,
  type PdsConfig,
} from "@/utils/mcp/pds";
import { resolveUserDriveConfig } from "@/utils/mcp/save-to-drive";
import type { Logger } from "@/utils/logger";

/**
 * Folder tools for a person's OWN drive space only. Every call is pinned to the
 * drive resolved from the caller's mailbox, so another person's space, and the
 * team or enterprise spaces, can never be reached. Delete only moves an item
 * to the drive's recycle bin (restorable); nothing is erased for good.
 */

const idShape = z.string().trim().min(1).max(128);
const nameShape = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((value) => !/[\\/\p{Cc}]/u.test(value), {
    message: "Names cannot contain slashes or control characters.",
  });

export const listDriveFilesInputShape = {
  ...mcpAccountSelectorShape,
  folderId: idShape
    .optional()
    .describe("Folder to list. Defaults to the top of your own drive space."),
  limit: z.number().int().min(1).max(100).optional(),
  marker: z
    .string()
    .trim()
    .max(2048)
    .optional()
    .describe("nextMarker from the previous page."),
};

export const createDriveFolderInputShape = {
  ...mcpAccountSelectorShape,
  name: nameShape.describe("Name of the new folder."),
  parentFolderId: idShape
    .optional()
    .describe("Folder to create it in. Defaults to the top of your space."),
};

export const renameDriveItemInputShape = {
  ...mcpAccountSelectorShape,
  itemId: idShape.describe("File or folder ID (from list_drive_files)."),
  newName: nameShape,
};

export const moveDriveItemInputShape = {
  ...mcpAccountSelectorShape,
  itemId: idShape.describe("File or folder ID (from list_drive_files)."),
  toFolderId: idShape.describe(
    'Destination folder ID, or "root" for the top of your space.',
  ),
};

export const deleteDriveItemInputShape = {
  ...mcpAccountSelectorShape,
  itemId: idShape.describe(
    "File or folder ID (from list_drive_files). It goes to the recycle bin and can be restored there.",
  ),
};

type DriveItem = {
  file_id: string;
  name: string;
  type?: string;
  size?: number;
  parent_file_id?: string;
  updated_at?: string;
};

function present(item: DriveItem) {
  return {
    id: item.file_id,
    name: item.name,
    kind: item.type === "folder" ? "folder" : "file",
    size: item.size,
    parentId: item.parent_file_id,
    updatedAt: item.updated_at,
  };
}

export async function ownDrive({
  userId,
  emailAccountId,
  emailAddress,
  fetchFn,
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  fetchFn?: typeof fetch;
}) {
  const config = getPdsConfig();
  if (!config)
    throw new Error(
      "Raven Drive is not set up on this server (PDS_DOMAIN_ID plus PDS_API_KEY or the AccessKey settings are missing).",
    );
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const driveConfig: PdsConfig = await resolveUserDriveConfig({
    config,
    email: emailAccount.email,
    fetchFn,
  });
  const driveId = await resolvePdsDriveId(driveConfig, fetchFn);
  return { emailAccount, driveConfig, driveId, fetchFn: fetchFn ?? fetch };
}

export type Base = {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
  fetchFn?: typeof fetch;
};

export async function listDriveFilesForMcp({
  folderId,
  limit = 50,
  marker,
  logger,
  ...rest
}: Base & { folderId?: string; limit?: number; marker?: string }) {
  const { emailAccount, driveConfig, driveId, fetchFn } = await ownDrive(rest);
  const result = await pdsCall<{ items?: DriveItem[]; next_marker?: string }>(
    driveConfig,
    "/v2/file/list",
    {
      drive_id: driveId,
      parent_file_id: folderId || "root",
      limit,
      ...(marker ? { marker } : {}),
      order_by: "name",
      order_direction: "ASC",
      fields: "*",
    },
    fetchFn,
  );
  logger.info("Listed drive folder", { count: result.items?.length ?? 0 });
  return {
    emailAccount,
    folderId: folderId || "root",
    items: (result.items ?? []).map(present),
    nextMarker: result.next_marker || undefined,
  };
}

export async function createDriveFolderForMcp({
  name,
  parentFolderId,
  logger,
  ...rest
}: Base & { name: string; parentFolderId?: string }) {
  const { emailAccount, driveConfig, driveId, fetchFn } = await ownDrive(rest);
  const created = await pdsCall<DriveItem>(
    driveConfig,
    "/v2/file/create",
    {
      drive_id: driveId,
      parent_file_id: parentFolderId || "root",
      name,
      type: "folder",
      // Never silently merge into or replace an existing folder.
      check_name_mode: "auto_rename",
    },
    fetchFn,
  );
  if (!created.file_id)
    throw new Error("Raven Drive did not create the folder.");
  logger.info("Created drive folder");
  return {
    emailAccount,
    folder: {
      id: created.file_id,
      name: created.name ?? name,
      parentId: parentFolderId || "root",
    },
  };
}

function assertNotRoot(itemId: string) {
  if (itemId === "root")
    throw new Error("The top of your drive space cannot be changed.");
}

export async function renameDriveItemForMcp({
  itemId,
  newName,
  logger,
  ...rest
}: Base & { itemId: string; newName: string }) {
  assertNotRoot(itemId);
  const { emailAccount, driveConfig, driveId, fetchFn } = await ownDrive(rest);
  const updated = await pdsCall<DriveItem>(
    driveConfig,
    "/v2/file/update",
    {
      drive_id: driveId,
      file_id: itemId,
      name: newName,
      check_name_mode: "refuse",
    },
    fetchFn,
  );
  logger.info("Renamed drive item");
  return {
    emailAccount,
    item: { id: itemId, name: updated.name ?? newName },
  };
}

export async function moveDriveItemForMcp({
  itemId,
  toFolderId,
  logger,
  ...rest
}: Base & { itemId: string; toFolderId: string }) {
  assertNotRoot(itemId);
  const { emailAccount, driveConfig, driveId, fetchFn } = await ownDrive(rest);
  // Same drive on both sides: nothing can be moved in or out of another space.
  const moved = await pdsCall<DriveItem>(
    driveConfig,
    "/v2/file/move",
    {
      drive_id: driveId,
      file_id: itemId,
      to_drive_id: driveId,
      to_parent_file_id: toFolderId,
      check_name_mode: "refuse",
    },
    fetchFn,
  );
  logger.info("Moved drive item");
  return {
    emailAccount,
    item: { id: moved.file_id ?? itemId, movedTo: toFolderId },
  };
}

export async function deleteDriveItemForMcp({
  itemId,
  logger,
  ...rest
}: Base & { itemId: string }) {
  assertNotRoot(itemId);
  const { emailAccount, driveConfig, driveId, fetchFn } = await ownDrive(rest);
  // Recycle bin only: restorable, never a permanent erase.
  const result = await pdsCall<{ async_task_id?: string }>(
    driveConfig,
    "/v2/recyclebin/trash",
    { drive_id: driveId, file_id: itemId },
    fetchFn,
  );
  logger.info("Moved drive item to the recycle bin");
  return {
    emailAccount,
    item: { id: itemId, status: "in recycle bin" },
    note: "The item is in the recycle bin for up to 180 days and can be restored with restore_drive_item. It is not erased permanently.",
    completed: !result.async_task_id,
  };
}

export const listRecycleBinInputShape = {
  ...mcpAccountSelectorShape,
  limit: z.number().int().min(1).max(100).optional(),
  marker: z
    .string()
    .trim()
    .max(2048)
    .optional()
    .describe("nextMarker from the previous page."),
};

export const restoreDriveItemInputShape = {
  ...mcpAccountSelectorShape,
  itemId: idShape.describe(
    "File or folder ID from list_recycle_bin (or from the delete result).",
  ),
};

export async function listRecycleBinForMcp({
  limit = 50,
  marker,
  logger,
  ...rest
}: Base & { limit?: number; marker?: string }) {
  const { emailAccount, driveConfig, driveId, fetchFn } = await ownDrive(rest);
  const result = await pdsCall<{ items?: DriveItem[]; next_marker?: string }>(
    driveConfig,
    "/v2/recyclebin/list",
    { drive_id: driveId, limit, ...(marker ? { marker } : {}) },
    fetchFn,
  );
  logger.info("Listed recycle bin", { count: result.items?.length ?? 0 });
  return {
    emailAccount,
    items: (result.items ?? []).map(present),
    nextMarker: result.next_marker || undefined,
  };
}

export async function restoreDriveItemForMcp({
  itemId,
  logger,
  ...rest
}: Base & { itemId: string }) {
  assertNotRoot(itemId);
  const { emailAccount, driveConfig, driveId, fetchFn } = await ownDrive(rest);
  // Same drive as the caller's own space: nothing outside it can be restored.
  const result = await pdsCall<{ async_task_id?: string }>(
    driveConfig,
    "/v2/recyclebin/restore",
    { drive_id: driveId, file_id: itemId },
    fetchFn,
  );
  logger.info("Restored drive item from the recycle bin");
  return {
    emailAccount,
    item: { id: itemId, status: "restored" },
    completed: !result.async_task_id,
  };
}
