"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Trans } from "@lingui/react/macro";
import { FilePlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toastError } from "@/components/Toast";
import { createRavenDriveDocumentAction } from "@/utils/actions/raven-drive";
import { getActionErrorMessage } from "@/utils/error";
import { isEditableFileName } from "@/utils/collabora/config";

type Space = { id: string; kind: "own" | "team"; emailAccountId: string };

export function EditDocumentButton({
  space,
  fileId,
  fileName,
}: {
  space: Space;
  fileId: string;
  fileName: string;
}) {
  if (!isEditableFileName(fileName)) return null;
  return (
    <Button asChild className="min-h-[44px]">
      <Link href={editPath(space, fileId)}>
        <Trans>Edit</Trans>
      </Link>
    </Button>
  );
}

export function NewDocumentMenu({
  space,
  folderId,
}: {
  space: Space;
  folderId: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function make(kind: "document" | "spreadsheet" | "presentation") {
    setBusy(true);
    const result = await createRavenDriveDocumentAction.bind(
      null,
      space.emailAccountId,
    )({
      kind,
      parentFolderId: folderId || undefined,
      spaceId: space.kind === "team" ? space.id : undefined,
    });
    setBusy(false);
    if (!result?.data) {
      toastError({ description: getActionErrorMessage(result ?? {}) });
      return;
    }
    router.push(editPath(space, result.data.fileId));
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="min-h-[44px]" disabled={busy}>
          <FilePlusIcon className="size-4" />
          <Trans>New</Trans>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem
          className="min-h-[44px]"
          onSelect={() => make("document")}
        >
          <Trans>Document</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          className="min-h-[44px]"
          onSelect={() => make("spreadsheet")}
        >
          <Trans>Spreadsheet</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem
          className="min-h-[44px]"
          onSelect={() => make("presentation")}
        >
          <Trans>Presentation</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function editPath(space: Space, fileId: string) {
  const query =
    space.kind === "team" ? `?space=${encodeURIComponent(space.id)}` : "";
  return `/${space.emailAccountId}/storage/raven-drive/edit/${encodeURIComponent(fileId)}${query}`;
}
