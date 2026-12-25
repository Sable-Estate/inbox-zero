import { z } from "zod";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  getPdsConfig,
  pdsCall,
  resolvePdsDriveId,
  type PdsConfig,
} from "@/utils/mcp/pds";
import {
  canUseSharedDriveKey,
  resolveUserDriveConfig,
} from "@/utils/mcp/save-to-drive";
import {
  assertRavenDriveEnabled,
  DRIVE_OFF_MESSAGE,
  DRIVE_SETUP_MESSAGE,
  getRavenDriveStatus,
} from "@/utils/mcp/drive-access";
import {
  listTeamSpaces,
  resolveTeamSpaceConfig,
} from "@/utils/mcp/team-spaces";
import type { Logger } from "@/utils/logger";

/**
 * Folder tools for a person's own Raven Drive space and the team spaces of the
 * teams they belong to.
 *
 * Without spaceId every call is pinned to the drive resolved from the caller's
 * mailbox. A spaceId is accepted only when it is the space of a team the
 * caller's organization member is on (OrgTeamMember). Another person's personal
 * space can never be reached. Delete only moves an item to the drive's recycle
 * bin (restorable); nothing is erased for good. No tool here shares a file or
 * changes who can open a space.
 */

const idShape = z.string().trim().min(1).max(128);
const spaceIdShape = idShape
  .optional()
  .describe(
    "Team space or enterprise space ID from list_drive_spaces. Leave out for your own drive space.",
  );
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
  spaceId: spaceIdShape,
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
  spaceId: spaceIdShape,
  name: nameShape.describe("Name of the new folder."),
  parentFolderId: idShape
    .optional()
    .describe("Folder to create it in. Defaults to the top of your space."),
};

export const renameDriveItemInputShape = {
  ...mcpAccountSelectorShape,
  spaceId: spaceIdShape,
  itemId: idShape.describe("File or folder ID (from list_drive_files)."),
  newName: nameShape,
};

export const moveDriveItemInputShape = {
  ...mcpAccountSelectorShape,
  spaceId: spaceIdShape,
  itemId: idShape.describe("File or folder ID (from list_drive_files)."),
  toFolderId: idShape.describe(
    'Destination folder ID, or "root" for the top of the destination space.',
  ),
  toSpaceId: idShape
    .optional()
    .describe(
      "Destination team space or enterprise space ID from list_drive_spaces. Leave out to stay in the same space; pass your own space ID to move back into it.",
    ),
};

export const listDriveSpacesInputShape = {
  ...mcpAccountSelectorShape,
};

export const deleteDriveItemInputShape = {
  ...mcpAccountSelectorShape,
  spaceId: spaceIdShape,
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
    userId,
    email: emailAccount.email,
    fetchFn,
    createSpace: false,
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

type SpaceKind = "own" | "team";

/**
 * The drive one call works on: the caller's own space, or the Raven Drive team
 * space of a team this mailbox's organization member belongs to. Team access
 * comes from our own OrgTeamMember rows, never from the drive's own listing,
 * and a team drive is always addressed by its explicit drive id.
 */
export async function resolveDriveSpace({
  spaceId,
  ...rest
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  fetchFn?: typeof fetch;
  spaceId?: string;
}) {
  if (!spaceId) {
    const own = await ownDrive(rest);
    return { ...own, spaceKind: "own" as SpaceKind };
  }

  await assertRavenDriveEnabled(rest.userId);
  const emailAccount = await resolveMcpEmailAccount({
    userId: rest.userId,
    emailAccountId: rest.emailAccountId,
    emailAddress: rest.emailAddress,
  });
  const driveConfig = await resolveTeamSpaceConfig({
    userId: rest.userId,
    emailAccountId: emailAccount.id,
    spaceId,
  });
  if (driveConfig)
    return {
      emailAccount,
      driveId: spaceId,
      driveConfig,
      fetchFn: rest.fetchFn ?? fetch,
      spaceKind: "team" as SpaceKind,
    };

  const own = await ownDrive(rest);
  if (spaceId === own.driveId) return { ...own, spaceKind: "own" as SpaceKind };
  throw new Error(
    "That space is not one of your team spaces. Use list_drive_spaces to see the spaces you can use.",
  );
}

export async function listDriveSpacesForMcp({ logger, ...rest }: Base) {
  const emailAccount = await resolveMcpEmailAccount(rest);
  const status = await getRavenDriveStatus(rest.userId);
  if (status === "off")
    return { emailAccount, spaces: [], message: DRIVE_OFF_MESSAGE };
  const shared =
    !!getPdsConfig()?.apiKey && canUseSharedDriveKey(emailAccount.email);
  if (status === "setting-up" && !shared) {
    const spaces = await listTeamSpaces(emailAccount.id);
    logger.info("Listed drive spaces", { count: spaces.length });
    return {
      emailAccount,
      spaces,
      ...(spaces.length === 0 ? { message: DRIVE_SETUP_MESSAGE } : {}),
    };
  }
  const own = await ownDrive(rest);
  const spaces = [
    {
      id: own.driveId,
      name: "Your own Raven Drive space",
      kind: "own" as const,
    },
    ...(await listTeamSpaces(own.emailAccount.id)),
  ];
  logger.info("Listed drive spaces", { count: spaces.length });
  return { emailAccount: own.emailAccount, spaces };
}

export async function listDriveFilesForMcp({
  folderId,
  limit = 50,
  marker,
  spaceId,
  logger,
  ...rest
}: Base & {
  folderId?: string;
  limit?: number;
  marker?: string;
  spaceId?: string;
}) {
  const unavailable = await driveListUnavailable(rest, spaceId);
  if (unavailable)
    return { ...unavailable, items: [], folderId: folderId || "root" };
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });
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

async function driveListUnavailable(
  rest: Omit<Base, "logger">,
  spaceId?: string,
) {
  const status = await getRavenDriveStatus(rest.userId);
  const emailAccount = await resolveMcpEmailAccount(rest);
  const unavailable = (message: string) => ({
    emailAccount,
    spaces: [],
    message,
  });
  if (status === "off") return unavailable(DRIVE_OFF_MESSAGE);
  if (status === "ready") return null;
  if (spaceId) return null;
  if (getPdsConfig()?.apiKey && canUseSharedDriveKey(emailAccount.email))
    return null;
  return unavailable(DRIVE_SETUP_MESSAGE);
}

export async function createDriveFolderForMcp({
  name,
  parentFolderId,
  spaceId,
  logger,
  ...rest
}: Base & { name: string; parentFolderId?: string; spaceId?: string }) {
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });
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
  spaceId,
  logger,
  ...rest
}: Base & { itemId: string; newName: string; spaceId?: string }) {
  assertNotRoot(itemId);
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });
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
  spaceId,
  toSpaceId,
  logger,
  ...rest
}: Base & {
  itemId: string;
  toFolderId: string;
  spaceId?: string;
  toSpaceId?: string;
}) {
  assertNotRoot(itemId);
  const from = await resolveDriveSpace({ ...rest, spaceId });
  // Both ends are checked the same way: only the caller's own space or a
  // team space the drive lists for them.
  const to =
    toSpaceId && toSpaceId !== from.driveId
      ? await resolveDriveSpace({ ...rest, spaceId: toSpaceId })
      : from;
  const moved = await pdsCall<DriveItem>(
    from.driveConfig,
    "/v2/file/move",
    {
      drive_id: from.driveId,
      file_id: itemId,
      to_drive_id: to.driveId,
      to_parent_file_id: toFolderId,
      check_name_mode: "refuse",
    },
    from.fetchFn,
  );
  logger.info("Moved drive item", { acrossSpaces: to !== from });
  return {
    emailAccount: from.emailAccount,
    item: {
      id: moved.file_id ?? itemId,
      movedTo: toFolderId,
      spaceId: to.driveId,
    },
  };
}

export async function deleteDriveItemForMcp({
  itemId,
  spaceId,
  logger,
  ...rest
}: Base & { itemId: string; spaceId?: string }) {
  assertNotRoot(itemId);
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });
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
  spaceId: spaceIdShape,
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
  spaceId: spaceIdShape,
  itemId: idShape.describe(
    "File or folder ID from list_recycle_bin (or from the delete result).",
  ),
};

export async function listRecycleBinForMcp({
  limit = 50,
  marker,
  spaceId,
  logger,
  ...rest
}: Base & { limit?: number; marker?: string; spaceId?: string }) {
  const unavailable = await driveListUnavailable(rest, spaceId);
  if (unavailable) return { ...unavailable, items: [] };
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });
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
  spaceId,
  logger,
  ...rest
}: Base & { itemId: string; spaceId?: string }) {
  assertNotRoot(itemId);
  const { emailAccount, driveConfig, driveId, fetchFn } =
    await resolveDriveSpace({ ...rest, spaceId });
  // Same drive as the space it was deleted from: nothing else can be restored.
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
