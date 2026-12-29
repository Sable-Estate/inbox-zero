"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useId, useRef, useState, type RefObject } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useQueryState } from "nuqs";
import { ChevronDownIcon, MailIcon, SearchIcon, XIcon } from "lucide-react";
import { MailSearchSurface } from "@inboxzero/mail-ui/MailListToolbarSurface";
import { MailSearchFiltersForm } from "@/app/(app)/[emailAccountId]/mail/MailSearchFilters";
import {
  MailSearchSuggestionOption,
  suggestionOptionId,
  useMailSearchSuggestions,
  type MailSearchSuggestion,
} from "@/app/(app)/[emailAccountId]/mail/MailSearchSuggestions";
import { Kbd } from "@/components/Kbd";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useSearchBoxCommands } from "@/hooks/useSearchBoxCommands";
import { fuzzySearch } from "@/lib/commands/fuzzy-search";
import type { Command } from "@/lib/commands/types";
import { useShortcuts } from "@/lib/shortcuts/useShortcuts";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  readRecentSearches,
  rememberRecentSearch,
} from "@/store/mail-search-history";
import { prefixPath } from "@/utils/path";
import { touchTarget } from "@/components/email-list/touch-target";
import { cn } from "@/utils";

export type SearchEverythingBoxProps =
  | {
      mode: "mail";
      /** Committed search query of the mail list. */
      searchQuery: string;
      onSearch: (query: string) => void;
      searchValue: string;
      onSearchChange: (query: string) => void;
      inputRef?: RefObject<HTMLInputElement | null>;
      searchLabels?: { name: string }[];
      searchFolders?: { name: string }[];
      searchVariant?: "gmail" | "outlook" | "common";
    }
  | { mode: "page" };

type BoxOption =
  | { type: "everything" }
  | { type: "mail" }
  | { type: "suggestion"; suggestion: MailSearchSuggestion }
  | { type: "command"; command: Command };

/**
 * The one search box. In Emails it replaces the list's field and keeps its
 * suggestions, filters and `q` parameter; elsewhere Enter opens the search
 * page. Enter on a command's exact name runs the command instead.
 */
export function SearchEverythingBox(props: SearchEverythingBoxProps) {
  const { t } = useLingui();
  const router = useRouter();
  const pathname = usePathname();
  const { emailAccountId } = useAccount();
  const mail = props.mode === "mail" ? props : null;
  const localRef = useRef<HTMLInputElement>(null);
  const inputRef = mail?.inputRef ?? localRef;
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [dismissed, setDismissed] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterDraft, setFilterDraft] = useState("");
  const [recentSearches, setRecentSearches] = useState<string[]>([]);

  // Outside the mail screen the draft follows the address: on the search page
  // Back and a sent link put the same words back in the box.
  const [qParam] = useQueryState("q");
  const identity = `${pathname}?q=${qParam ?? ""}`;
  const [pageDraft, setPageDraft] = useState<{
    identity: string;
    value: string;
  }>();
  const draft = mail
    ? mail.searchValue
    : pageDraft?.identity === identity
      ? pageDraft.value
      : (qParam ?? "");
  const setDraft = (value: string) => {
    if (mail) mail.onSearchChange(value);
    else setPageDraft({ identity, value });
  };

  const commands = useSearchBoxCommands({ enabled: focused });
  const matchingCommands = fuzzySearch(draft, commands).slice(0, 6);
  const suggestions = useMailSearchSuggestions({
    draft,
    emailAccountId,
    enabled: Boolean(mail) && focused && !filtersOpen && !dismissed,
    recentSearches,
  });

  const options: BoxOption[] = [];
  if (draft.trim()) {
    options.push({ type: "everything" });
    if (mail) options.push({ type: "mail" });
  }
  if (mail) {
    for (const suggestion of suggestions) {
      options.push({ type: "suggestion", suggestion });
    }
  }
  for (const command of matchingCommands) {
    options.push({ type: "command", command });
  }
  const firstCommandIndex = options.findIndex(
    (option) => option.type === "command",
  );
  const dropdownOpen =
    focused && !dismissed && !filtersOpen && options.length > 0;
  const highlightedIndex =
    activeIndex >= 0 && activeIndex < options.length ? activeIndex : -1;

  const commitMailSearch = (query: string) => {
    if (!mail) return;
    const trimmed = query.trim();
    if (trimmed) rememberRecentSearch(emailAccountId, trimmed);
    mail.onSearch(trimmed);
  };

  const commitEverythingSearch = (query: string) => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setDismissed(true);
    setActiveIndex(-1);
    inputRef.current?.blur();
    router.push(
      prefixPath(emailAccountId, `/search?q=${encodeURIComponent(trimmed)}`),
    );
  };

  const executeCommand = (command: Command) => {
    if (command.disabled) return;
    setDismissed(true);
    setActiveIndex(-1);
    inputRef.current?.blur();
    command.action();
  };

  const runOption = (option: BoxOption) => {
    if (option.type === "everything") commitEverythingSearch(draft);
    else if (option.type === "mail") commitMailSearch(draft);
    else if (option.type === "suggestion") {
      commitMailSearch(option.suggestion.query);
    } else executeCommand(option.command);
  };

  // The mail screen keeps its own `/` handler; elsewhere this box takes it.
  // The registry already keeps `/` inert while typing or inside a dialog.
  useShortcuts(
    mail
      ? {}
      : {
          search: () => {
            inputRef.current?.focus();
          },
        },
  );

  const surface = (
    <MailSearchSurface
      active={filtersOpen}
      className={mail ? "max-sm:h-11" : undefined}
      searchIcon={<SearchIcon className="size-3.5 shrink-0" />}
      onSubmit={(event) => {
        event.preventDefault();
        commitEverythingSearch(draft);
      }}
      controls={
        mail ? (
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t`Show search options`}
              aria-expanded={filtersOpen}
              className={cn(
                "flex h-full w-7 shrink-0 items-center justify-center rounded-r-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                touchTarget,
                filtersOpen && "text-foreground",
              )}
            >
              <ChevronDownIcon
                className={cn(
                  "size-3.5 transition-transform",
                  filtersOpen && "rotate-180",
                )}
              />
            </button>
          </PopoverTrigger>
        ) : (
          <span className="hidden shrink-0 items-center pr-2 sm:flex">
            <Kbd>/</Kbd>
          </span>
        )
      }
    >
      <input
        ref={inputRef}
        value={draft}
        placeholder={t`Search everything`}
        enterKeyHint="search"
        role="combobox"
        aria-label={t`Search everything`}
        aria-autocomplete="list"
        aria-expanded={dropdownOpen}
        aria-controls={dropdownOpen ? listId : undefined}
        aria-activedescendant={
          highlightedIndex >= 0
            ? suggestionOptionId(listId, highlightedIndex)
            : undefined
        }
        // The forms plugin sizes untyped inputs at 1rem, so the size has
        // to be stated for the field to match the rest of the toolbar.
        className="h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-foreground text-sm outline-none focus:ring-0 placeholder:text-muted-foreground"
        onChange={(event) => {
          setDraft(event.target.value);
          setActiveIndex(-1);
          setDismissed(false);
        }}
        onFocus={() => {
          if (mail) setRecentSearches(readRecentSearches(emailAccountId));
          setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
          setActiveIndex(-1);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && dropdownOpen) {
            event.preventDefault();
            setActiveIndex(Math.min(highlightedIndex + 1, options.length - 1));
            return;
          }
          if (event.key === "ArrowUp" && dropdownOpen) {
            event.preventDefault();
            setActiveIndex(Math.max(highlightedIndex - 1, -1));
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            if (highlightedIndex >= 0) {
              runOption(options[highlightedIndex]);
              return;
            }
            const exact = draft.trim()
              ? commands.find(
                  (command) =>
                    !command.disabled &&
                    command.label.trim().toLowerCase() ===
                      draft.trim().toLowerCase(),
                )
              : undefined;
            if (exact) {
              executeCommand(exact);
              return;
            }
            commitEverythingSearch(draft);
            return;
          }
          if (event.key !== "Escape") return;
          if (mail) {
            // The mail-wide Escape shortcut also clears the search, so a
            // press handled here must not reach it.
            if (dropdownOpen || filtersOpen || draft || mail.searchQuery) {
              event.preventDefault();
            }
            if (dropdownOpen) {
              setDismissed(true);
              setActiveIndex(-1);
              return;
            }
            if (filtersOpen) {
              setFiltersOpen(false);
              return;
            }
            if (draft || mail.searchQuery) {
              mail.onSearchChange("");
              mail.onSearch("");
            } else {
              inputRef.current?.blur();
            }
            return;
          }
          if (dropdownOpen) {
            event.preventDefault();
            setDismissed(true);
            setActiveIndex(-1);
          } else {
            inputRef.current?.blur();
          }
        }}
      />
      {mail && (draft || mail.searchQuery) ? (
        <button
          type="button"
          aria-label={t`Clear search`}
          onClick={() => mail.onSearch("")}
          className={cn(
            "flex shrink-0 items-center justify-center rounded p-0.5 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            touchTarget,
          )}
        >
          <XIcon className="size-3.5" />
        </button>
      ) : null}
    </MailSearchSurface>
  );

  const field = (
    <div
      className={cn(
        "relative min-w-0 flex-1",
        // On a phone the toolbar's other buttons would squeeze the field to
        // nothing, so it takes a row of its own below them.
        mail && "max-sm:order-last max-sm:min-w-[12rem] max-sm:basis-full",
      )}
    >
      {surface}
      {dropdownOpen ? (
        <div
          aria-label={t`Search suggestions`}
          className="absolute top-full right-0 left-0 z-20 mt-1 max-h-[60vh] overflow-y-auto rounded-lg border border-border bg-popover py-1 text-popover-foreground text-sm shadow-md"
          id={listId}
          role="listbox"
        >
          {options.map((option, index) => {
            const optionId = suggestionOptionId(listId, index);
            const active = index === highlightedIndex;
            if (option.type === "suggestion") {
              return (
                <MailSearchSuggestionOption
                  active={active}
                  id={optionId}
                  key={`${option.suggestion.kind}:${option.suggestion.query}`}
                  onSelect={(suggestion) => commitMailSearch(suggestion.query)}
                  suggestion={option.suggestion}
                />
              );
            }
            return (
              <div key={optionKey(option)}>
                {index === firstCommandIndex ? (
                  <div
                    className="px-3 pt-2 pb-1 text-muted-foreground text-xs"
                    role="presentation"
                  >
                    <Trans>Do something</Trans>
                  </div>
                ) : null}
                <div
                  aria-selected={active}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 px-3 py-1.5",
                    active && "bg-accent text-accent-foreground",
                  )}
                  id={optionId}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    runOption(option);
                  }}
                  role="option"
                  tabIndex={-1}
                >
                  {option.type === "everything" ? (
                    <>
                      <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">
                        <Trans>Search for “{draft.trim()}”</Trans>
                      </span>
                      <span className="shrink-0 text-muted-foreground text-xs">
                        <Trans>Enter</Trans>
                      </span>
                    </>
                  ) : option.type === "mail" ? (
                    <>
                      <MailIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">
                        <Trans>Search only in Emails</Trans>
                      </span>
                    </>
                  ) : (
                    <>
                      {option.command.icon ? (
                        <option.command.icon className="size-4 shrink-0 text-muted-foreground" />
                      ) : null}
                      <span className="min-w-0 flex-1 truncate">
                        {option.command.label}
                      </span>
                      {option.command.shortcut ? (
                        <Kbd>{option.command.shortcut}</Kbd>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );

  if (mail) {
    return (
      <Popover
        modal
        open={filtersOpen}
        onOpenChange={(open) => {
          if (open) setFilterDraft(draft);
          setFiltersOpen(open);
        }}
      >
        <PopoverAnchor asChild>{field}</PopoverAnchor>
        <PopoverContent
          align="start"
          sideOffset={6}
          className="max-h-[calc(100dvh-6rem)] w-[min(34rem,calc(100vw-1.5rem))] overflow-y-auto p-4"
          onPointerDownOutside={(event) => {
            const target = event.target as HTMLElement | null;
            if (target?.closest("[data-radix-select-viewport]")) {
              event.preventDefault();
            }
          }}
        >
          {filtersOpen ? (
            <MailSearchFiltersForm
              key={JSON.stringify([mail.searchVariant ?? "gmail", filterDraft])}
              filterDraft={filterDraft}
              searchFolders={mail.searchFolders ?? []}
              searchLabels={mail.searchLabels ?? []}
              searchVariant={mail.searchVariant ?? "gmail"}
              onSearch={(query) => {
                commitMailSearch(query);
                setFiltersOpen(false);
              }}
            />
          ) : null}
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <div className="sticky top-0 z-30 border-b bg-background px-4 py-2 max-md:pl-10">
      <div className="mx-auto w-full max-w-[1000px]">{field}</div>
    </div>
  );
}

function optionKey(option: BoxOption): string {
  if (option.type === "command") return `command:${option.command.id}`;
  return option.type;
}
