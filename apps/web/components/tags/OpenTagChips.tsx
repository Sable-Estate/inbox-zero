"use client";

import { TagChip } from "@/components/tags/TagChips";
import { acceptOrRefuse } from "@/components/tags/tag-actions";
import { useTagContext } from "@/components/tags/use-tag-text";
import { usePlaceTags } from "@/components/tags/use-tags";
import type { TagPlace } from "@/utils/engine/tags/place-types";

// All the tags of the open email, conversation or file; a press on a
// suggestion accepts it and its x refuses it.
export function OpenTagChips({
  place,
  enabled,
}: {
  place: TagPlace;
  enabled: boolean;
}) {
  const ctx = useTagContext();
  const value = usePlaceTags(place, enabled);
  if (!value?.tags.length) return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {value.tags.map((tag) => (
        <TagChip
          key={tag.id ?? `${tag.kind}-${tag.name}`}
          onAccept={() =>
            acceptOrRefuse({ ctx, place, current: value, tag, state: "on" })
          }
          onRemove={() =>
            acceptOrRefuse({ ctx, place, current: value, tag, state: "off" })
          }
          tag={tag}
        />
      ))}
    </span>
  );
}
