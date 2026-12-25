import type { MessageDescriptor } from "@lingui/core";
import {
  getMailCategories,
  getMailNavPath,
} from "@/app/(app)/[emailAccountId]/mail/MailSidebar";
import {
  getLabelTree,
  type SidebarLabel,
} from "@/app/(app)/[emailAccountId]/mail/label-tree";
import { splitLabelsByListVisibility } from "@/app/(app)/[emailAccountId]/mail/label-visibility";
import { getMailSidebarFolders } from "@/app/(app)/[emailAccountId]/mail/outlook-folder-list";
import type { EmailLabel } from "@/providers/email-label-types";
import type { MailboxLabelCount } from "@/utils/mail-engine/label-count-targets";
import type { OutlookFolder } from "@/utils/outlook/folders";

export type FolderPickerEntry = {
  kind: "category" | "folder" | "label";
  id: string;
  name: string;
  depth: number;
  /** Path below the mailbox, as the side menu opens it. */
  path: `/${string}`;
  /** Where the count of this entry is in the label counts. */
  countId?: string;
};

/**
 * What the side menu lists below the folders, in its order and nesting:
 * categories, Outlook folders, then the labels that are visible in the label
 * list. Hidden labels stay out; the side menu keeps them in its overflow.
 */
export function getFolderPickerEntries({
  isGoogle,
  isOutlook,
  labels,
  folders,
  countsById,
  i18n,
}: {
  isGoogle: boolean;
  isOutlook: boolean;
  labels: EmailLabel[];
  folders: OutlookFolder[];
  countsById: Map<string, MailboxLabelCount>;
  i18n: { _: (message: MessageDescriptor) => string };
}): FolderPickerEntry[] {
  const categories = getMailCategories({ isGoogle, isOutlook }).map(
    (category): FolderPickerEntry => ({
      kind: "category",
      id: category.type,
      name: i18n._(category.label),
      depth: 0,
      path: getMailNavPath({ kind: "type", type: category.type }),
    }),
  );
  const folderEntries = (isOutlook ? getMailSidebarFolders(folders) : []).map(
    (folder): FolderPickerEntry => ({
      kind: "folder",
      id: folder.id,
      name: folder.displayName,
      depth: folder.depth,
      path: getMailNavPath({ kind: "folder", folderId: folder.id }),
      countId: folder.id,
    }),
  );
  const { visibleLabels } = splitLabelsByListVisibility({ labels, countsById });
  const labelEntries = getLabelTree(visibleLabels, isGoogle).flatMap((node) =>
    flattenLabel(node, 0),
  );
  return [...categories, ...folderEntries, ...labelEntries];
}

function flattenLabel(node: SidebarLabel, depth: number): FolderPickerEntry[] {
  return [
    {
      kind: "label",
      id: node.label.id,
      name: node.name,
      depth,
      path: getMailNavPath({ kind: "label", labelId: node.label.id }),
      countId: node.label.id,
    },
    ...node.children.flatMap((child) => flattenLabel(child, depth + 1)),
  ];
}
