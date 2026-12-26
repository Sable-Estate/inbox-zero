"use client";

import { CheckIcon, TagIcon } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTagMenu } from "@/components/tags/use-tags";

// The chip "Tag" of a list: "All tags" and the person's tags. The choice is
// kept by the caller (in the address, as `tag=`). Not shown when the engine is
// off or nothing of the person is indexed.
export function TagFilterChip({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (tagId: string | null) => void;
}) {
  const { t } = useLingui();
  const { enabled, tags } = useTagMenu();
  if (!enabled) return null;
  const selected = tags.find((tag) => tag.id === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={t`Tag`}
          className="max-sm:min-h-11"
          size="sm"
          variant={value ? "secondary" : "outline"}
        >
          <TagIcon className="mr-1.5 size-3.5" />
          {selected ? selected.name : <Trans>Tag</Trans>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
        <DropdownMenuItem
          className="max-sm:min-h-11"
          onSelect={() => onChange(null)}
        >
          <span className="mr-2 inline-block size-4">
            {value === null ? <CheckIcon className="size-4" /> : null}
          </span>
          <Trans>All tags</Trans>
        </DropdownMenuItem>
        {tags.map((tag) => (
          <DropdownMenuItem
            className="max-sm:min-h-11"
            key={tag.id}
            onSelect={() => onChange(tag.id)}
          >
            <span className="mr-2 inline-block size-4">
              {value === tag.id ? <CheckIcon className="size-4" /> : null}
            </span>
            {tag.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
