import { z } from "zod";
import { tagPlaceSchema } from "@/utils/engine/tags/place-types";

const tagKind = z.enum(["project", "legal", "company", "topic"]);
const tagState = z.enum(["on", "suggested", "off"]);
const tagName = z.string().trim().min(1).max(80);

export const setTagBody = z.object({
  places: z.array(tagPlaceSchema).min(1).max(500),
  tagId: z.string().min(1).max(128),
  state: tagState,
});

export const restoreTagStatesBody = z.object({
  entries: z
    .array(
      z.object({
        place: tagPlaceSchema,
        tagId: z.string().min(1).max(128),
        state: tagState,
        prelude: tagState.optional(),
      }),
    )
    .min(1)
    .max(2000),
});

export const createTagBody = z.object({
  name: tagName,
  kind: tagKind,
  places: z.array(tagPlaceSchema).max(500),
});

export const renameTagBody = z.object({
  tagId: z.string().min(1).max(128),
  name: tagName,
});

export const deleteTagBody = z.object({ tagId: z.string().min(1).max(128) });

export const restoreDeletedTagBody = z.object({
  name: tagName,
  kind: tagKind,
  uses: z
    .array(
      z.object({
        connectionId: z.string().min(1).max(128),
        itemId: z.string().min(1).max(512),
      }),
    )
    .max(10_000),
});

export const deleteTagIfUnusedBody = deleteTagBody;
