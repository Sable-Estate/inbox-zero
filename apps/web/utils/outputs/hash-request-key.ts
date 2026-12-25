import { createHash } from "node:crypto";

/**
 * The requestKey for an output saved by an AI app (via save_output), unique
 * per user. A chat message id is used directly instead for the UI Save
 * button, since a message is already a stable, unique request identity.
 */
export function hashOutputRequestKey({
  userId,
  clientId,
  title,
  text,
  sources,
}: {
  userId: string;
  clientId?: string;
  title: string;
  text: string;
  sources: unknown;
}): string {
  const hash = createHash("sha256");
  hash.update(userId);
  hash.update("\u0000");
  hash.update(clientId ?? "");
  hash.update("\u0000");
  hash.update(title);
  hash.update("\u0000");
  hash.update(text);
  hash.update("\u0000");
  hash.update(JSON.stringify(sources));
  return hash.digest("hex");
}
