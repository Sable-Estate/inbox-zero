"use client";

import { useLingui } from "@lingui/react/macro";
import type { TagText } from "@/components/tags/tag-actions";

export function useTagText(): TagText {
  const { t } = useLingui();
  return {
    added: t`Tag added`,
    removed: t`Tag removed`,
    madeAndAdded: t`Tag made and added`,
    accepted: t`Suggestion accepted`,
    refused: t`Suggestion refused`,
    deleted: t`Tag deleted`,
    failed: t`Couldn't change tags. Try again.`,
  };
}
