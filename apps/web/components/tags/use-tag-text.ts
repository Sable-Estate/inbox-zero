"use client";

import { useLingui } from "@lingui/react/macro";
import { useSWRConfig } from "swr";
import type { TagContext } from "@/components/tags/tag-actions";

// The words of the toasts in the person's language, and the cache of the app.
export function useTagContext(): TagContext {
  const { t } = useLingui();
  const { mutate } = useSWRConfig();
  return {
    mutate,
    text: {
      added: t`Tag added`,
      removed: t`Tag removed`,
      madeAndAdded: t`Tag made and added`,
      accepted: t`Suggestion accepted`,
      refused: t`Suggestion refused`,
      deleted: t`Tag deleted`,
      cantUndo: t`Can't undo`,
      deletedPartly: t`Tag deleted. Undo brings back its first 10,000 uses.`,
      failed: t`Couldn't change tags. Try again.`,
      partlyChanged: t`Some of them may have been changed`,
    },
  };
}
