import type { ChipColor } from "@/app/(app)/[emailAccountId]/mail/MailLabelChip";
import type { TagKind, TagUse } from "@/utils/engine/types";

export const TAG_KINDS: TagKind[] = ["project", "legal", "company", "topic"];

const KIND_COLOR: Record<TagKind, ChipColor> = {
  project: "blue",
  legal: "purple",
  company: "green",
  topic: "gray",
};

export function tagKindColor(kind: TagKind): ChipColor {
  return KIND_COLOR[kind];
}

const MAX_CHIPS_ON_A_ROW = 2;

// Tags stand before mail labels, at most two on a row, then "+N".
export function planTagChips(tags: TagUse[], max = MAX_CHIPS_ON_A_ROW) {
  return { shown: tags.slice(0, max), more: Math.max(0, tags.length - max) };
}

export type PickerCheck = "on" | "some" | "off";

// A check if every selected place has the tag, a dash if only some do.
export function pickerCheck(
  tagId: string,
  tagsOfPlaces: (TagUse[] | undefined)[],
): PickerCheck {
  const has = tagsOfPlaces.filter((tags) =>
    tags?.some((t) => t.id === tagId && !t.suggested),
  ).length;
  if (has === 0) return "off";
  return has === tagsOfPlaces.length ? "on" : "some";
}

// A press on a check: on and some go off only when all have it; else on.
export function nextState(check: PickerCheck): "on" | "off" {
  return check === "on" ? "off" : "on";
}

export function matchTags<T extends { name: string }>(
  tags: T[],
  search: string,
) {
  const needle = search.trim().toLowerCase();
  if (!needle) return tags;
  return tags.filter((t) => t.name.toLowerCase().includes(needle));
}

// An unknown name offers the four kinds; a known one offers none.
export function canMakeTag(
  tags: { name: string; kind: TagKind }[],
  name: string,
) {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return false;
  return !tags.some((t) => t.name.toLowerCase() === wanted);
}
