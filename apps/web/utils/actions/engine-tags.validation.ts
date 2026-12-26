import { z } from "zod";
import { tagPlaceSchema } from "@/utils/engine/tags/place-types";

const tagKind = z.enum(["project", "legal", "company", "topic"]);
const tagState = z.enum(["on", "suggested", "off"]);
const restoredState = z.enum(["on", "suggested", "off", "unknown"]);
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
        state: restoredState,
        prelude: z.literal("on,off").optional(),
        decisionIds: z
          .array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/))
          .min(1)
          .max(100)
          .optional(),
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
        refKind: z.enum(["item", "thread"]),
        ref: z.string().min(1).max(512),
      }),
    )
    .max(10_000),
});

export const deleteTagIfUnusedBody = deleteTagBody;

export const decideTagSuggestionBody = z.object({
  place: tagPlaceSchema,
  tagId: z.string().min(1).max(128),
  action: z.enum(["accept", "refuse"]),
});

export const refuseProjectSuggestionBody = z.object({
  place: tagPlaceSchema,
  projectId: z.string().min(1).max(128),
});

export const undoSuggestionDecisionsBody = z.object({
  decisionIds: z.array(z.string().trim().min(1).max(200)).min(1).max(500),
});
