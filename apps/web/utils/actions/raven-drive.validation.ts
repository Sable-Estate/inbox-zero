import { z } from "zod";

const id = z.string().trim().min(1).max(128);
const name = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((value) => !/[\\/\p{Cc}]/u.test(value));
const space = z.object({ spaceId: id.optional() });

export const driveFolderInput = space.extend({
  name,
  parentFolderId: id.optional(),
  reuseExisting: z.boolean().optional(),
});
export const driveRenameInput = space.extend({ itemId: id, newName: name });
export const driveMoveInput = space.extend({
  itemIds: z.array(id).min(1).max(100),
  toFolderId: id,
  toSpaceId: id.optional(),
  taskIds: z.record(z.string(), id).optional(),
});
export const driveDeleteInput = space.extend({
  itemIds: z.array(id).min(1).max(100),
  taskIds: z.record(z.string(), id).optional(),
});
export const driveRestoreInput = space.extend({
  itemId: id,
  taskId: id.optional(),
});
export const driveStarInput = space.extend({
  itemId: id,
  starred: z.boolean(),
});
export const driveShareInput = space.extend({
  itemId: id,
  expiresAt: z.iso.date(),
});
export const driveStopShareInput = z.object({ shareId: id });

export const driveNewDocumentInput = space.extend({
  kind: z.enum(["document", "spreadsheet", "presentation"]),
  parentFolderId: id.optional(),
});
