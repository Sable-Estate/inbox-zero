"use client";

import { MailListToolbarSurface } from "@inboxzero/mail-ui/MailListToolbarSurface";
import { memo, type ReactNode, type RefObject } from "react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  MailIcon,
  MailOpenIcon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SplitIcon,
  StarIcon,
  StarOffIcon,
  TagIcon,
  TagsIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { MailLayoutMode } from "@/app/(app)/[emailAccountId]/mail/types";
import { SnoozeButton } from "@/app/(app)/[emailAccountId]/mail/SnoozeButton";
import { SearchEverythingBox } from "@/components/SearchEverythingBox";
import { Tooltip } from "@/components/Tooltip";
import { useSidebar } from "@/components/ui/sidebar";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { touchTargetMd } from "@/components/email-list/touch-target";
import { cn } from "@/utils";

export type ListToolbarProps = {
  layout: MailLayoutMode;
  expandedPreview: boolean;
  /** Committed search query. */
  searchQuery: string;
  onSearch: (query: string) => void;
  searchValue: string;
  onSearchChange: (query: string) => void;
  /** Lets `/` focus the mail search field from the shortcut handler. */
  searchInputRef?: RefObject<HTMLInputElement | null>;
  /** Gmail labels or Outlook categories offered in the Search dropdown. */
  searchLabels?: { name: string }[];
  searchFolders?: { name: string }[];
  searchVariant?: "gmail" | "outlook" | "common";
  onToggleLayout: () => void;
  onTogglePreview: () => void;
  bundleInbox: boolean;
  /** Omitted outside the single-account inbox, where bundling never applies. */
  onToggleBundleInbox?: () => void;
  groupBySender: boolean;
  /** Omitted outside the single-account inbox, where grouping never applies. */
  onToggleGroupBySender?: () => void;
  onToggleAssistant: () => void;
  onOpenAllSettings?: () => void;
  /** Omitted where the setup card can't apply, or while it's open. */
  onOpenSetup?: () => void;
  /** Marks the view options menu until the reader has been through setup once. */
  isSetupSuggested: boolean;
  /** Rendered here only when the split tabs row isn't showing to hold it. */
  selectAll?: ReactNode;
  /** The mailbox and folder pickers, shown beside the folder when nothing is selected. */
  pickers?: ReactNode;
  selectedCount: number;
  onSnoozeSelected: () => void;
  onArchiveSelected: () => void;
  /** Set when every selected conversation is already archived; replaces Archive. */
  onMoveToInboxSelected?: () => void;
  /** Set when every selected conversation is in Trash or Spam; replaces Archive and Snooze. */
  onPutBackSelected?: () => void;
  onDeleteSelected: () => void;
  isUnreadSelected: boolean;
  onMarkReadSelected: () => void;
  onMarkUnreadSelected: () => void;
  /** True when every selected conversation is already starred. */
  isStarredSelected: boolean;
  onStarSelected: () => void;
  /** Omitted when the current view can't label (combined inboxes). */
  onLabelSelected?: () => void;
  /** Omitted when tags are off or no selected conversation can carry one. */
  onTagsSelected?: () => void;
  /** Omitted when there's no split the senders could join. */
  onAddToSplitSelected?: () => void;
  onClearSelection: () => void;
  /** Opens the mail navigation panel on screens too narrow for the rail. */
  onOpenMailNav: () => void;
};

export const ListToolbar = memo(function ListToolbar({
  layout,
  expandedPreview,
  searchQuery = "",
  onSearch,
  onSearchChange,
  searchValue,
  searchInputRef,
  searchLabels,
  searchFolders,
  searchVariant = "gmail",
  onToggleLayout,
  onTogglePreview,
  bundleInbox,
  onToggleBundleInbox,
  groupBySender,
  onToggleGroupBySender,
  onToggleAssistant,
  onOpenAllSettings,
  onOpenSetup,
  isSetupSuggested,
  selectAll,
  pickers,
  selectedCount,
  onSnoozeSelected,
  onArchiveSelected,
  onMoveToInboxSelected,
  onPutBackSelected,
  onDeleteSelected,
  isUnreadSelected,
  onMarkReadSelected,
  onMarkUnreadSelected,
  isStarredSelected,
  onStarSelected,
  onLabelSelected,
  onAddToSplitSelected,
  onTagsSelected,
  onClearSelection,
  onOpenMailNav,
}: ListToolbarProps) {
  const { t } = useLingui();
  const { state } = useSidebar();
  const isSidebarCollapsed = !state.includes("left-sidebar");

  return (
    <MailListToolbarSurface
      className={cn(
        "mail-list-toolbar max-md:flex-wrap",
        selectedCount > 0 && "flex-wrap !gap-1",
        isSidebarCollapsed && "sidebar-collapsed",
      )}
    >
      <button
        type="button"
        onClick={onOpenMailNav}
        aria-label={t`Open navigation`}
        className={cn(toolbarButton, "w-8 justify-center px-0 lg:hidden")}
      >
        <PanelLeftIcon className="size-3.5" />
      </button>
      {selectAll}
      {selectedCount === 0 ? pickers : null}

      {selectedCount > 0 ? (
        <>
          <span
            aria-live="polite"
            className="min-w-16 flex-1 truncate font-medium text-sm"
          >
            <Plural value={selectedCount} one="# selected" other="# selected" />
          </span>

          {onMoveToInboxSelected || onPutBackSelected ? (
            <Tooltip
              content={onPutBackSelected ? t`Put back` : t`Move to inbox`}
            >
              <button
                type="button"
                onClick={onPutBackSelected ?? onMoveToInboxSelected}
                aria-label={onPutBackSelected ? t`Put back` : t`Move to inbox`}
                className={cn(toolbarButton, "w-8 justify-center px-0")}
              >
                <ArchiveRestoreIcon className="size-3.5" />
              </button>
            </Tooltip>
          ) : (
            <Tooltip shortcuts={["archive"]}>
              <button
                type="button"
                onClick={onArchiveSelected}
                aria-label={t`Archive`}
                className={cn(toolbarButton, "w-8 justify-center px-0")}
              >
                <ArchiveIcon className="size-3.5" />
              </button>
            </Tooltip>
          )}

          <Tooltip
            content={isUnreadSelected ? t`Mark as read` : undefined}
            shortcuts={isUnreadSelected ? undefined : ["markUnread"]}
          >
            <button
              type="button"
              onClick={
                isUnreadSelected ? onMarkReadSelected : onMarkUnreadSelected
              }
              aria-label={
                isUnreadSelected ? t`Mark as read` : t`Mark as unread`
              }
              className={cn(toolbarButton, "w-8 justify-center px-0")}
            >
              {isUnreadSelected ? (
                <MailOpenIcon className="size-3.5" />
              ) : (
                <MailIcon className="size-3.5" />
              )}
            </button>
          </Tooltip>

          {onPutBackSelected ? null : (
            <SnoozeButton
              onClick={onSnoozeSelected}
              compactClassName={cn(toolbarButton, "w-8 justify-center px-0")}
            />
          )}

          <Tooltip shortcuts={["star"]}>
            <button
              type="button"
              onClick={onStarSelected}
              aria-label={isStarredSelected ? t`Unstar` : t`Star`}
              className={cn(
                toolbarButton,
                "w-8 justify-center px-0 max-md:hidden",
              )}
            >
              {isStarredSelected ? (
                <StarOffIcon className="size-3.5" />
              ) : (
                <StarIcon className="size-3.5" />
              )}
            </button>
          </Tooltip>

          <Tooltip shortcuts={["delete"]}>
            <button
              type="button"
              onClick={onDeleteSelected}
              aria-label={t`Delete`}
              className={cn(
                toolbarButton,
                "w-8 justify-center px-0 hover:bg-destructive/10 hover:text-destructive",
              )}
            >
              <Trash2Icon className="size-3.5" />
            </button>
          </Tooltip>

          {onLabelSelected ? (
            <Tooltip shortcuts={["label"]}>
              <button
                type="button"
                onClick={onLabelSelected}
                aria-label={t`Label`}
                className={cn(
                  toolbarButton,
                  "w-8 justify-center px-0 max-md:hidden",
                )}
              >
                <TagIcon className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}

          {onTagsSelected ? (
            <Tooltip shortcuts={["tags"]}>
              <button
                type="button"
                onClick={onTagsSelected}
                aria-label={t`Tags`}
                className={cn(toolbarButton, "px-2 max-md:hidden")}
              >
                <TagsIcon className="size-3.5" />
                <span className="ml-1.5 max-md:sr-only">
                  <Trans>Tags</Trans>
                </span>
              </button>
            </Tooltip>
          ) : null}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t`More selection actions`}
                className={cn(
                  toolbarButton,
                  "w-8 justify-center px-0",
                  !onAddToSplitSelected && "md:hidden",
                )}
              >
                <MoreHorizontalIcon className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {/* On a phone the rarer actions are folded in here. */}
              <DropdownMenuItem className="md:hidden" onSelect={onStarSelected}>
                {isStarredSelected ? (
                  <StarOffIcon className="mr-2 size-4" />
                ) : (
                  <StarIcon className="mr-2 size-4" />
                )}
                {isStarredSelected ? (
                  <Trans>Unstar</Trans>
                ) : (
                  <Trans>Star</Trans>
                )}
              </DropdownMenuItem>
              {onLabelSelected ? (
                <DropdownMenuItem
                  className="md:hidden"
                  onSelect={onLabelSelected}
                >
                  <TagIcon className="mr-2 size-4" />
                  <Trans>Label</Trans>
                </DropdownMenuItem>
              ) : null}
              {onTagsSelected ? (
                <DropdownMenuItem
                  className="md:hidden"
                  onSelect={onTagsSelected}
                >
                  <TagsIcon className="mr-2 size-4" />
                  <Trans>Tags</Trans>
                </DropdownMenuItem>
              ) : null}
              {onAddToSplitSelected ? (
                <DropdownMenuItem onSelect={onAddToSplitSelected}>
                  <SplitIcon className="mr-2 size-4" />
                  <Trans>Add senders to split</Trans>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>

          <Tooltip
            shortcuts={[{ id: "backToList", label: t`Clear selection` }]}
          >
            <button
              type="button"
              onClick={onClearSelection}
              aria-label={t`Clear selection`}
              className={cn(toolbarButton, "w-8 justify-center px-0")}
            >
              <XIcon className="size-3.5" />
            </button>
          </Tooltip>
        </>
      ) : (
        <SearchEverythingBox
          // Reset the advanced-search form when the committed query changes.
          key={searchQuery}
          mode="mail"
          searchQuery={searchQuery}
          onSearch={onSearch}
          onSearchChange={onSearchChange}
          searchValue={searchValue}
          inputRef={searchInputRef}
          searchLabels={searchLabels}
          searchFolders={searchFolders}
          searchVariant={searchVariant}
        />
      )}

      {selectedCount === 0 ? (
        <ViewOptionsMenu
          layout={layout}
          expandedPreview={expandedPreview}
          onToggleLayout={onToggleLayout}
          onTogglePreview={onTogglePreview}
          bundleInbox={bundleInbox}
          onToggleBundleInbox={onToggleBundleInbox}
          groupBySender={groupBySender}
          onToggleGroupBySender={onToggleGroupBySender}
          onOpenAllSettings={onOpenAllSettings}
          onOpenSetup={onOpenSetup}
          isSetupSuggested={isSetupSuggested}
        />
      ) : null}

      {selectedCount === 0 ? (
        <Tooltip shortcuts={["toggleAssistant"]}>
          <button
            type="button"
            onClick={onToggleAssistant}
            aria-label={t`Toggle the assistant`}
            className={cn(
              toolbarButton,
              "w-8 justify-center bg-blue-500/10 px-0 text-blue-600 hover:bg-blue-500/20 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300",
            )}
          >
            <SparklesIcon className="size-4" />
          </button>
        </Tooltip>
      ) : null}
    </MailListToolbarSurface>
  );
});

function ViewOptionsMenu({
  layout,
  expandedPreview,
  onToggleLayout,
  onTogglePreview,
  bundleInbox,
  onToggleBundleInbox,
  groupBySender,
  onToggleGroupBySender,
  onOpenAllSettings,
  onOpenSetup,
  isSetupSuggested,
}: Pick<
  ListToolbarProps,
  | "layout"
  | "expandedPreview"
  | "onToggleLayout"
  | "onTogglePreview"
  | "bundleInbox"
  | "onToggleBundleInbox"
  | "groupBySender"
  | "onToggleGroupBySender"
  | "onOpenAllSettings"
  | "onOpenSetup"
  | "isSetupSuggested"
>) {
  const { t } = useLingui();
  return (
    <DropdownMenu>
      <Tooltip content={t`View options`}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t`View options`}
            className={cn(toolbarButton, "relative w-8 justify-center px-0")}
          >
            <SlidersHorizontalIcon className="size-3.5" />
            {isSetupSuggested && onOpenSetup ? (
              <span className="absolute top-1 right-1 flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-blue-500 opacity-75 motion-reduce:animate-none" />
                <span className="relative inline-flex size-2 rounded-full bg-blue-500" />
              </span>
            ) : null}
          </button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-64">
        {onToggleBundleInbox ? (
          <DropdownMenuCheckboxItem
            checked={bundleInbox}
            onCheckedChange={onToggleBundleInbox}
          >
            <Trans>Bundle low-priority emails</Trans>
          </DropdownMenuCheckboxItem>
        ) : null}
        {onToggleGroupBySender ? (
          <DropdownMenuCheckboxItem
            checked={groupBySender}
            onCheckedChange={onToggleGroupBySender}
          >
            <Trans>Group by sender</Trans>
          </DropdownMenuCheckboxItem>
        ) : null}
        <DropdownMenuCheckboxItem
          checked={expandedPreview}
          onCheckedChange={onTogglePreview}
        >
          <Trans>Expanded preview text</Trans>
          <DropdownMenuShortcut>
            {getShortcutHint("togglePreview")}
          </DropdownMenuShortcut>
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={layout === "split"}
          onCheckedChange={onToggleLayout}
        >
          <Trans>Split view</Trans>
          <DropdownMenuShortcut>
            {getShortcutHint("toggleLayout")}
          </DropdownMenuShortcut>
        </DropdownMenuCheckboxItem>
        {(onOpenAllSettings || onOpenSetup) && <DropdownMenuSeparator />}
        {onOpenAllSettings && (
          <DropdownMenuItem onSelect={onOpenAllSettings} inset>
            <Trans>Choose what All shows</Trans>
          </DropdownMenuItem>
        )}
        {onOpenSetup && (
          <DropdownMenuItem onSelect={onOpenSetup}>
            <SettingsIcon className="size-4" />
            {isSetupSuggested ? (
              <Trans>Set up your inbox</Trans>
            ) : (
              <Trans>Run mail setup again</Trans>
            )}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const toolbarButton = `flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${touchTargetMd}`;
