import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import type { Command } from "./types";

const THEME_OPTIONS = [
  { theme: "dark", label: msg`Set Theme: Dark`, icon: MoonIcon },
  { theme: "light", label: msg`Set Theme: Light`, icon: SunIcon },
  { theme: "system", label: msg`Set Theme: System`, icon: MonitorIcon },
] as const;

/** Shared by the command bar and the search box so both offer the same themes. */
export function buildThemeCommands(
  setTheme: (theme: string) => void,
  i18n: I18n,
): Command[] {
  return THEME_OPTIONS.map(({ theme, label, icon }) => ({
    id: `theme-${theme}`,
    label: i18n._(label),
    icon,
    section: "settings",
    keywords: ["theme", "appearance", "mode", theme],
    action: () => setTheme(theme),
  }));
}
