import { getMailAccountUrl } from "@/app/(app)/[emailAccountId]/mail/mail-account-url";

export const MAIL_FOLDERS = [
  { type: "inbox", name: "Inbox" },
  { type: "draft", name: "Drafts" },
  { type: "scheduled", name: "Scheduled" },
  { type: "sent", name: "Sent" },
  { type: "snoozed", name: "Snoozed" },
  { type: "archive", name: "Archive" },
  { type: "spam", name: "Spam" },
  { type: "trash", name: "Trash" },
  { type: "starred", name: "Starred" },
] as const;

/** One mailbox opens as the account switcher does; the folder stays where it is. */
export function getSingleMailboxUrl(accountId: string, search: string) {
  const params = new URLSearchParams(search);
  const folderType = params.get("type");
  const next = new URLSearchParams();
  if (folderType && !params.has("labelId") && !params.has("folderId")) {
    next.set("type", folderType);
  }
  return getMailAccountUrl(accountId, next.toString());
}

/** All inboxes keeps the folder, and drops what only makes sense for one mailbox. */
export function getAllMailboxesUrl(accountId: string, search: string) {
  const params = new URLSearchParams(search);
  const next = new URLSearchParams({ accountScope: "all" });
  const folderType = params.get("type");
  if (folderType && !params.has("labelId") && !params.has("folderId")) {
    next.set("type", folderType);
  }
  return `/${accountId}/mail?${next.toString()}`;
}

export function getFolderUrl(accountId: string, search: string, type: string) {
  const params = new URLSearchParams(search);
  for (const key of [
    "labelId",
    "folderId",
    "split",
    "thread-id",
    "thread-account-id",
    "side-panel-thread-id",
    "search",
  ]) {
    params.delete(key);
  }
  if (type === "inbox") params.delete("type");
  else params.set("type", type);
  const query = params.toString();
  return `/${accountId}/mail${query ? `?${query}` : ""}`;
}
