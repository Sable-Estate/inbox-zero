import { z } from "zod";

// What a person points at in a list: an email conversation of one mailbox or a
// file. Ours ids only; the engine's ids are found by `resolvePlaces`.
export const tagPlaceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("email"),
    emailAccountId: z.string().min(1).max(64),
    threadId: z.string().min(1).max(256),
  }),
  z.object({ kind: z.literal("file"), fileId: z.string().min(1).max(64) }),
]);

export type TagPlace = z.infer<typeof tagPlaceSchema>;

export function placeKey(place: TagPlace) {
  return place.kind === "email"
    ? `email:${place.emailAccountId}:${place.threadId}`
    : `file:${place.fileId}`;
}
