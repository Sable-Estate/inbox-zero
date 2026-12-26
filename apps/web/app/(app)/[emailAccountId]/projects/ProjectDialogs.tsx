"use client";

import { useProjectError } from "./useProjectError";
import { useState } from "react";
import useSWR from "swr";
import { useAction } from "next-safe-action/hooks";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastError, toastSuccess } from "@/components/Toast";
import { addPersonAction, changeProjectAction } from "@/utils/actions/projects";
import { cn } from "@/utils";
import type { GetProjectColleaguesResponse } from "@/app/api/user/projects/[projectId]/colleagues/route";

export function AddPersonDialog({
  projectId,
  open,
  onOpenChange,
  onAdded,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: () => void;
}) {
  const { t } = useLingui();
  const projectError = useProjectError();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<{ userId: string; name: string } | null>(
    null,
  );
  const { data, mutate } = useSWR<GetProjectColleaguesResponse>(
    open ? `/api/user/projects/${projectId}/colleagues` : null,
  );
  const { execute, isExecuting } = useAction(addPersonAction, {
    onSuccess: () => {
      toastSuccess({ description: t`${chosen?.name ?? ""} was added` });
      setChosen(null);
      onOpenChange(false);
      onAdded();
      mutate();
    },
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  const colleagues = data?.status === "ok" ? data.data : [];
  const shown = colleagues.filter((c) =>
    `${c.name} ${c.email}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) setChosen(null);
        onOpenChange(value);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Add a person</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Colleagues of your organization.</Trans>
          </DialogDescription>
        </DialogHeader>
        {data?.status === "unreachable" && (
          <p role="status" className="text-sm">
            <Trans>Projects can&apos;t be reached right now</Trans>
          </p>
        )}
        <Input
          aria-label={t`Search colleagues`}
          placeholder={t`Search colleagues`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="min-h-[44px]"
        />
        <div className="max-h-64 overflow-y-auto">
          {shown.map((colleague) => (
            <button
              key={colleague.userId}
              type="button"
              aria-pressed={chosen?.userId === colleague.userId}
              onClick={() =>
                setChosen({ userId: colleague.userId, name: colleague.name })
              }
              className={cn(
                "block min-h-[44px] w-full border-b border-border px-3 py-2 text-left text-sm hover:bg-accent",
                chosen?.userId === colleague.userId && "bg-accent",
              )}
            >
              <span className="block truncate font-medium">
                {colleague.name}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                {colleague.email}
              </span>
            </button>
          ))}
          {data?.status === "ok" && shown.length === 0 && (
            <p className="px-3 py-4 text-sm text-muted-foreground">
              <Trans>No colleagues to add.</Trans>
            </p>
          )}
        </div>
        {chosen && (
          <p className="text-sm">
            <Trans>{chosen.name} will see everything in this project.</Trans>
          </p>
        )}
        <DialogFooter>
          <Button
            disabled={!chosen}
            loading={isExecuting}
            onClick={() =>
              chosen && execute({ projectId, colleagueUserId: chosen.userId })
            }
            className="min-h-[44px]"
          >
            <Trans>Add</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RenameDialog({
  projectId,
  name,
  open,
  onOpenChange,
  onDone,
}: {
  projectId: string;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const projectError = useProjectError();
  const [value, setValue] = useState(name);
  const { execute, isExecuting } = useAction(changeProjectAction, {
    onSuccess: () => {
      onOpenChange(false);
      onDone();
    },
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Rename</Trans>
          </DialogTitle>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (value.trim()) execute({ projectId, name: value });
          }}
        >
          <Input
            autoFocus
            aria-label={t`Name`}
            value={value}
            maxLength={200}
            onChange={(event) => setValue(event.target.value)}
            className="min-h-[44px]"
          />
          <DialogFooter>
            <Button
              type="submit"
              loading={isExecuting}
              disabled={!value.trim()}
              className="min-h-[44px]"
            >
              <Trans>Save</Trans>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// Asked once: what the person added stays, or goes with them.
export function LeaveDialog({
  open,
  onOpenChange,
  onLeave,
  busy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLeave: (takeOut: boolean) => void;
  busy: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Leave this project?</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              You won&apos;t see it any more. What you added can stay for the
              others, or you can take it out too.
            </Trans>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onLeave(true)}
            className="min-h-[44px]"
          >
            <Trans>Take it out too</Trans>
          </Button>
          <Button
            disabled={busy}
            onClick={() => onLeave(false)}
            className="min-h-[44px]"
          >
            <Trans>What you added stays</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
