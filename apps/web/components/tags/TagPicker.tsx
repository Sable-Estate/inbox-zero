"use client";

import { useState } from "react";
import useSWR from "swr";
import { CheckIcon, MinusIcon, MoreHorizontalIcon } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { useKindLabel } from "@/components/tags/TagChips";
import {
  deleteTag,
  pressNewTag,
  pressTag,
  renameTag,
} from "@/components/tags/tag-actions";
import {
  canMakeTag,
  matchTags,
  nextState,
  pickerCheck,
  TAG_KINDS,
} from "@/components/tags/tag-model";
import { useTagContext } from "@/components/tags/use-tag-text";
import {
  fetchPlaceValues,
  useTagMenu,
  withNames,
  type PlaceTagsValue,
} from "@/components/tags/use-tags";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import type { TagKind } from "@/utils/engine/types";

const MAX_READ = 500;

// One picker for every list: a menu on a computer, a sheet on a phone. A press
// puts a tag on or off and the picker stays open.
export function TagPicker({
  places,
  selectedCount,
  onClose,
}: {
  places: TagPlace[];
  // How many were selected; more than `places` when some cannot take a tag.
  selectedCount?: number;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const isMobile = useIsMobile();
  const body = (
    <TagPickerBody
      onClose={onClose}
      places={places}
      selectedCount={selectedCount}
    />
  );
  if (isMobile) {
    return (
      <Sheet onOpenChange={(open) => !open && onClose()} open>
        <SheetContent className="max-h-[80dvh] p-0" side="bottom">
          <SheetTitle className="sr-only">{t`Tags`}</SheetTitle>
          {body}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog onOpenChange={(open) => !open && onClose()} open>
      <DialogContent className="overflow-hidden p-0 sm:max-w-md">
        <DialogTitle className="sr-only">{t`Tags`}</DialogTitle>
        {body}
      </DialogContent>
    </Dialog>
  );
}

function TagPickerBody({
  places,
  selectedCount,
  onClose,
}: {
  places: TagPlace[];
  selectedCount?: number;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const kindLabel = useKindLabel();
  const ctx = useTagContext();
  const covered = places.length;
  const { tags } = useTagMenu();
  const [search, setSearch] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // Read in groups of 20 (the address stays short); `engine-tags:` keys are
  // read again after every change.
  const { data } = useSWR(
    `engine-tags:picker:${places.slice(0, MAX_READ).map(placeKey).join("|")}`,
    async () => {
      const read = places.slice(0, MAX_READ);
      const groups: TagPlace[][] = [];
      for (let i = 0; i < read.length; i += 20)
        groups.push(read.slice(i, i + 20));
      const answers = await Promise.all(
        groups.map((group) => fetchPlaceValues(group)),
      );
      return Object.assign({}, ...answers) as Record<string, PlaceTagsValue>;
    },
    { revalidateOnFocus: false },
  );
  const current = new Map<string, PlaceTagsValue | undefined>();
  for (const place of places) {
    const key = placeKey(place);
    current.set(
      key,
      data?.[key]
        ? { ...data[key], tags: withNames(data[key].tags, tags) }
        : undefined,
    );
  }

  const tagsOfPlaces = places.map((p) => current.get(placeKey(p))?.tags);
  const shown = matchTags(tags, search);
  const name = search.trim();
  const newRowLabel = (kind: TagKind) => {
    if (kind === "project") return t`New project`;
    if (kind === "legal") return t`Legal`;
    if (kind === "company") return t`Customer or supplier`;
    return t`Topic`;
  };
  const press = async (action: () => Promise<unknown>) => {
    await action();
    // The picker's own read follows the press.
  };

  return (
    <Command shouldFilter={false}>
      <CommandInput
        onValueChange={setSearch}
        placeholder={t`Search or make a tag`}
        value={search}
      />
      {selectedCount !== undefined && selectedCount > places.length ? (
        <p className="px-3 py-1.5 text-xs text-muted-foreground">
          {t`Tags ${covered} of ${selectedCount}: older emails can't have tags yet`}
        </p>
      ) : null}
      <CommandList className="max-h-[60dvh]">
        <CommandGroup>
          {shown.map((tag) => {
            if (renamingId === tag.id)
              return (
                <RenameForm
                  id={tag.id}
                  key={tag.id}
                  name={tag.name}
                  onDone={() => setRenamingId(null)}
                />
              );
            const check = pickerCheck(tag.id, tagsOfPlaces);
            return (
              <CommandItem
                aria-checked={
                  check === "on" ? true : check === "some" ? "mixed" : false
                }
                className="min-h-11 justify-between gap-2 sm:min-h-0"
                key={tag.id}
                onSelect={() =>
                  press(() =>
                    pressTag({
                      ctx,
                      places,
                      current,
                      tag: { ...tag, kind: tag.kind as TagKind },
                      state: nextState(check),
                    }),
                  )
                }
                value={tag.id}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="flex size-4 items-center justify-center">
                    {check === "on" ? (
                      <CheckIcon className="size-4" />
                    ) : check === "some" ? (
                      <MinusIcon className="size-4" />
                    ) : null}
                  </span>
                  <span className="truncate">{tag.name}</span>
                  <span className="text-muted-foreground text-xs">
                    {kindLabel(tag.kind as TagKind)}
                  </span>
                </span>
                <TagMenu
                  id={tag.id}
                  name={tag.name}
                  onRename={() => setRenamingId(tag.id)}
                />
              </CommandItem>
            );
          })}
        </CommandGroup>
        {name && canMakeTag(tags, name) ? (
          <CommandGroup heading={t`Make “${name}” as`}>
            {TAG_KINDS.map((kind) => (
              <CommandItem
                className="min-h-11 sm:min-h-0"
                key={kind}
                onSelect={() =>
                  press(async () => {
                    await pressNewTag({ ctx, places, current, name, kind });
                    setSearch("");
                  })
                }
                value={`make-${kind}`}
              >
                {newRowLabel(kind)}
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
        {!name && shown.length === 0 ? (
          <CommandEmpty>
            <Trans>No tags yet. Type a name to make one.</Trans>
          </CommandEmpty>
        ) : null}
      </CommandList>
      <button className="sr-only" onClick={onClose} type="button">
        <Trans>Close</Trans>
      </button>
    </Command>
  );
}

// Rename and delete live in a small menu on each tag.
function TagMenu({
  id,
  name,
  onRename,
}: {
  id: string;
  name: string;
  onRename: () => void;
}) {
  const { t } = useLingui();
  const ctx = useTagContext();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t`Tag options for ${name}`}
        className="flex size-7 items-center justify-center rounded hover:bg-accent max-sm:size-11"
        onClick={(event) => event.stopPropagation()}
      >
        <MoreHorizontalIcon className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onClick={(event) => event.stopPropagation()}
      >
        <DropdownMenuItem onSelect={onRename}>
          <Trans>Rename</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => deleteTag(ctx, id)}>
          <Trans>Delete</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RenameForm({
  id,
  name,
  onDone,
}: {
  id: string;
  name: string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const ctx = useTagContext();
  const [value, setValue] = useState(name);
  return (
    <form
      className="p-1"
      onSubmit={async (event) => {
        event.preventDefault();
        if (await renameTag(ctx, id, value.trim())) onDone();
      }}
    >
      <input
        aria-label={t`New name for ${name}`}
        className="h-9 w-full rounded border bg-background px-2 text-sm"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") onDone();
        }}
        ref={(node) => node?.focus()}
        value={value}
      />
    </form>
  );
}
