export type FolderRole =
  | "inbox"
  | "sent"
  | "drafts"
  | "trash"
  | "junk"
  | "archive";

type FolderInfo = { path: string; specialUse?: string };

const SPECIAL_USE: Record<string, FolderRole> = {
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\Trash": "trash",
  "\\Junk": "junk",
  "\\Archive": "archive",
};

const NAMES: Record<Exclude<FolderRole, "inbox">, string[]> = {
  sent: [
    "sent",
    "sent items",
    "sent mail",
    "sent messages",
    "已发送",
    "已发送邮件",
    "发件箱",
    "已发邮件",
  ],
  drafts: ["drafts", "draft", "草稿", "草稿箱"],
  trash: [
    "trash",
    "deleted",
    "deleted items",
    "deleted messages",
    "bin",
    "已删除",
    "已删除邮件",
    "垃圾桶",
    "回收站",
  ],
  junk: [
    "junk",
    "junk e-mail",
    "junk email",
    "spam",
    "bulk mail",
    "垃圾邮件",
    "垃圾箱",
  ],
  archive: ["archive", "archives", "all mail", "归档", "存档", "已归档"],
};

/**
 * Finds the standard folders: first by the server's special-use marks, then by
 * the usual names in English and Chinese. Folders that match neither stay the
 * person's own folders.
 */
export function detectFolderRoles(
  folders: FolderInfo[],
): Partial<Record<FolderRole, string>> {
  const roles: Partial<Record<FolderRole, string>> = {};
  const inbox = folders.find((f) => f.path.toUpperCase() === "INBOX");
  if (inbox) roles.inbox = inbox.path;

  for (const folder of folders) {
    const role = folder.specialUse ? SPECIAL_USE[folder.specialUse] : undefined;
    if (role && !roles[role]) roles[role] = folder.path;
  }
  for (const folder of folders) {
    const leaf = folder.path.split(/[/.]/).pop()?.trim().toLowerCase() ?? "";
    for (const role of Object.keys(NAMES) as Array<keyof typeof NAMES>) {
      if (!roles[role] && NAMES[role].includes(leaf)) roles[role] = folder.path;
    }
  }
  return roles;
}

export function roleOfFolder(
  roles: Partial<Record<FolderRole, string>>,
  path: string,
): FolderRole | null {
  for (const [role, folder] of Object.entries(roles)) {
    if (folder === path) return role as FolderRole;
  }
  return null;
}
