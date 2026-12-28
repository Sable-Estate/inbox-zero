/**
 * A message id names a folder, that folder's UIDVALIDITY and the UID. When the
 * server changes UIDVALIDITY the old ids no longer match anything, so a stale
 * id is "not found" and never points at some other message.
 */
export type ImapMessageRef = {
  folder: string;
  uidValidity: number;
  uid: number;
};

const PREFIX = "imap";

export function encodeMessageId(ref: ImapMessageRef): string {
  const folder = Buffer.from(ref.folder, "utf8").toString("base64url");
  return `${PREFIX}.${folder}.${ref.uidValidity}.${ref.uid}`;
}

export function decodeMessageId(id: string): ImapMessageRef | null {
  const parts = id.split(".");
  if (parts.length !== 4 || parts[0] !== PREFIX) return null;
  const [, folder, uidValidity, uid] = parts;
  if (!(folder && /^\d+$/.test(uidValidity ?? "") && /^\d+$/.test(uid ?? ""))) {
    return null;
  }
  return {
    folder: Buffer.from(folder, "base64url").toString("utf8"),
    uidValidity: Number(uidValidity),
    uid: Number(uid),
  };
}

export class ImapMessageNotFoundError extends Error {
  constructor() {
    super("Message not found");
    this.name = "ImapMessageNotFoundError";
  }
}
