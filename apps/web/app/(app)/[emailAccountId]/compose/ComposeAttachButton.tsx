"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { FolderIcon, LaptopIcon, PaperclipIcon } from "lucide-react";
import { Tooltip } from "@/components/Tooltip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function ComposeAttachButton({
  disabled,
  ravenDriveReady,
  menuOpen,
  onMenuOpenChange,
  onAttachFromDevice,
  onAttachFromRavenDrive,
  shortcutOwnerId,
}: {
  disabled: boolean;
  ravenDriveReady: boolean;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  onAttachFromDevice: () => void;
  onAttachFromRavenDrive: () => void;
  shortcutOwnerId: string;
}) {
  const { t } = useLingui();

  if (!ravenDriveReady) {
    return (
      <Tooltip shortcuts={["attachFiles"]}>
        <Button
          aria-label={t`Attach files`}
          className="hover:bg-transparent"
          disabled={disabled}
          onClick={onAttachFromDevice}
          size="icon"
          type="button"
          variant="ghostMuted"
        >
          <PaperclipIcon className="size-4" />
        </Button>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
      <Tooltip shortcuts={["attachFiles"]}>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={t`Attach files`}
            className="hover:bg-transparent"
            disabled={disabled}
            size="icon"
            type="button"
            variant="ghostMuted"
          >
            <PaperclipIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        data-compose-shortcut-owner={shortcutOwnerId}
      >
        <DropdownMenuItem onSelect={onAttachFromDevice}>
          <LaptopIcon className="size-4" />
          <Trans>From this device</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onAttachFromRavenDrive}>
          <FolderIcon className="size-4" />
          <Trans>From Raven Drive</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
