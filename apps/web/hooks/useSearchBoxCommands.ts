"use client";

import { useLingui } from "@lingui/react/macro";
import { useMemo } from "react";
import { useTheme } from "next-themes";
import { PenLineIcon } from "lucide-react";
import { useCommandPaletteCommands } from "@/hooks/useCommandPaletteCommands";
import { buildThemeCommands } from "@/lib/commands/theme-commands";
import type { Command } from "@/lib/commands/types";
import { useComposeModal } from "@/providers/ComposeModalProvider";
import { env } from "@/env";

/** The command bar's commands, offered while typing in the search box. */
export function useSearchBoxCommands({ enabled }: { enabled: boolean }) {
  const { i18n, t } = useLingui();
  const { onOpen } = useComposeModal();
  const { setTheme } = useTheme();
  const { commands } = useCommandPaletteCommands({ enabled });

  return useMemo<Command[]>(() => {
    const compose: Command[] = env.NEXT_PUBLIC_MAIL_APP_ENABLED
      ? [
          {
            id: "compose",
            label: t`New email`,
            icon: PenLineIcon,
            section: "actions",
            keywords: ["compose", "write", "email", "new"],
            action: onOpen,
          },
        ]
      : [];
    return [...compose, ...commands, ...buildThemeCommands(setTheme, i18n)];
  }, [commands, onOpen, setTheme, i18n, t]);
}
