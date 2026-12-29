import { z } from "zod";

const id = z.string().trim().min(1);

export const createProjectBody = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(["project", "legal"]),
});
export const changeProjectBody = z.object({
  projectId: id,
  name: z.string().trim().min(1).max(200).optional(),
  archived: z.boolean().optional(),
});
export const projectIdBody = z.object({ projectId: id });
export const addPersonBody = z.object({ projectId: id, colleagueUserId: id });
export const removePersonBody = z.object({ projectId: id, personId: id });
export const leaveProjectBody = z.object({
  projectId: id,
  takeOut: z.boolean(),
});
export const itemBody = z.object({ projectId: id, itemId: id });
export const undoItemBody = z.object({ projectId: id, undoId: id });
export const addToProjectBody = z.object({
  projectId: id,
  target: z.discriminatedUnion("kind", [
    z.object({
      kind: z.enum(["thread", "message"]),
      emailAccountId: id,
      id,
    }),
    z.object({ kind: z.literal("file"), storageFileId: id }),
  ]),
});
export const undoAddToProjectBody = z.object({
  projectId: id,
  rowIds: z.array(id).min(1).max(1000),
});
export const shareIdBody = z.object({ shareId: id });
