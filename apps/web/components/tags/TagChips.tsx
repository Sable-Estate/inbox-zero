"use client";

import { XIcon } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import {
  CHIP_CLASSES,
  type ChipColor,
} from "@/app/(app)/[emailAccountId]/mail/MailLabelChip";
import { planTagChips, tagKindColor } from "@/components/tags/tag-model";
import { cn } from "@/utils";
import type { TagUse } from "@/utils/engine/types";

type TagActions = {
  onAccept: (tag: TagUse) => void;
  onRemove: (tag: TagUse) => void;
};

// The chips of a row: tags before mail labels, at most two, then "+N".
export function tagChipElements(tags: TagUse[], actions?: TagActions) {
  const { shown, more } = planTagChips(tags);
  return [
    ...shown.map((tag) => (
      <TagChip
        key={`tag-${tag.id ?? `${tag.kind}-${tag.name}`}`}
        onAccept={actions && (() => actions.onAccept(tag))}
        onRemove={actions && (() => actions.onRemove(tag))}
        tag={tag}
      />
    )),
    ...(more > 0 ? [<MoreTags count={more} key="tags-more" />] : []),
  ];
}

export function TagChip({
  tag,
  onAccept,
  onRemove,
  className,
  labels,
}: {
  tag: TagUse;
  onAccept?: () => void;
  onRemove?: () => void;
  className?: string;
  // Spoken words for a chip that is not a plain tag, such as a project to add to.
  labels?: { accept: string; refuse: string };
}) {
  const { t } = useLingui();
  const kindLabel = useKindLabel()(tag.kind);
  const color: ChipColor = tagKindColor(tag.kind);
  const suggested = tag.suggested === true;
  // A tag from a project has no x; a suggestion is accepted by a press.
  const canRemove = !tag.derived && onRemove;
  const name = tag.name;
  const spoken = suggested
    ? t`${name}, ${kindLabel} tag, suggested`
    : t`${name}, ${kindLabel} tag`;
  return (
    <span
      className={cn(
        "relative isolate inline-flex min-w-0 max-w-full items-center gap-0.5 whitespace-nowrap rounded-md border border-transparent px-1.5 py-px text-xs leading-4 before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-md before:border before:content-['']",
        CHIP_CLASSES[color],
        suggested && "before:border-dashed before:bg-transparent",
        className,
      )}
      data-tag-chip=""
      data-suggested={suggested || undefined}
      data-tag-kind={tag.kind}
    >
      {suggested && onAccept ? (
        <button
          aria-label={
            labels?.accept ?? t`Accept ${name}, ${kindLabel} tag, suggested`
          }
          className="relative min-w-0 truncate hover:underline max-sm:after:absolute max-sm:after:-inset-2 max-sm:after:content-['']"
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onAccept();
          }}
          type="button"
        >
          {tag.name}
        </button>
      ) : (
        <span className="min-w-0 truncate">
          {tag.name}
          <span className="sr-only">{spoken}</span>
        </span>
      )}
      {canRemove ? (
        <button
          aria-label={
            labels?.refuse ??
            (suggested ? t`Refuse tag ${name}` : t`Remove tag ${name}`)
          }
          className="relative -mr-0.5 shrink-0 rounded-sm max-sm:after:absolute max-sm:after:-inset-3 max-sm:after:content-['']"
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onRemove();
          }}
          type="button"
        >
          <XIcon className="size-3" />
        </button>
      ) : null}
    </span>
  );
}

function MoreTags({ count }: { count: number }) {
  const { t } = useLingui();
  return (
    <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs">
      +{count}
      <span className="sr-only">{t`more tags`}</span>
    </span>
  );
}

export function useKindLabel() {
  const { t } = useLingui();
  return (kind: TagUse["kind"]) => {
    if (kind === "project") return t`project`;
    if (kind === "legal") return t`legal`;
    if (kind === "company") return t`customer or supplier`;
    return t`topic`;
  };
}
