"use client";

import { Switch } from "@/components/ui/switch";

// The switch is 24px tall; the pseudo-element grows the tap area to 44px.
const TOUCH_TARGET =
  "relative after:absolute after:inset-x-0 after:-inset-y-2.5 after:content-['']";

export function RavenDriveChoice({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border px-4 py-2">
      <div className="min-w-0">
        <p id="raven-drive-choice-title" className="text-sm font-medium">
          Raven Drive
        </p>
        <p
          id="raven-drive-choice-description"
          className="text-xs text-muted-foreground"
        >
          Your own space for files. You can change this later in Settings.
        </p>
      </div>
      <Switch
        className={TOUCH_TARGET}
        checked={enabled}
        onCheckedChange={onChange}
        aria-labelledby="raven-drive-choice-title"
        aria-describedby="raven-drive-choice-description"
      />
    </div>
  );
}
