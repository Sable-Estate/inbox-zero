"use client";

import { useState } from "react";
import useSWR from "swr";
import { useAtom, useSetAtom } from "jotai";
import { useAction } from "next-safe-action/hooks";
import { Trans, useLingui } from "@lingui/react/macro";
import { FolderPlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { NewProjectForm } from "@/components/NewProjectForm";
import { toastError, toastInfo, toastSuccess } from "@/components/Toast";
import { useProjectsAvailability } from "@/hooks/useProjectsEnabled";
import type { EngineSource } from "@/utils/engine/types";
import {
  addToProjectTargetAtom,
  type AddToProjectTarget,
} from "@/store/add-to-project";
import { addToProjectAction } from "@/utils/actions/projects";
import { getActionErrorMessage } from "@/utils/error";
import type { GetProjectResponse } from "@/app/api/user/projects/[projectId]/route";
import type { GetProjectsResponse } from "@/app/api/user/projects/route";

const WATCH_MS = 3000;
const WATCH_LIMIT = 40;

// A menu line; shown only where projects exist and the content can be read.
export function AddToProjectMenuItem({
  target,
  source,
  canAdd = true,
}: {
  target: AddToProjectTarget;
  source: EngineSource;
  canAdd?: boolean;
}) {
  const { enabled, sources } = useProjectsAvailability();
  const setTarget = useSetAtom(addToProjectTargetAtom);
  if (!enabled || !canAdd || !sources.includes(source)) return null;
  return (
    <DropdownMenuItem onSelect={() => setTarget(target)}>
      <FolderPlusIcon aria-hidden className="mr-2 size-4" />
      <Trans>Add to project</Trans>
    </DropdownMenuItem>
  );
}

export function AddToProjectDialog() {
  const { t } = useLingui();
  const [target, setTarget] = useAtom(addToProjectTargetAtom);
  const [creating, setCreating] = useState(false);
  const { data, mutate } = useSWR<GetProjectsResponse>(
    target ? "/api/user/projects" : null,
  );
  const close = () => {
    setTarget(null);
    setCreating(false);
  };

  const { execute } = useAction(addToProjectAction, {
    onError: ({ error }) =>
      toastError({ description: getActionErrorMessage(error) }),
  });
  const add = (project: { id: string; name: string }) => {
    if (!target) return;
    toastInfo({ title: t`Adding…`, description: project.name, id: project.id });
    execute({ projectId: project.id, target });
    watch(project, t`Added to ${project.name}`, t`Couldn't be added`);
    close();
  };

  const projects =
    data?.status === "ok" ? data.data.filter((p) => !p.archived) : [];
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Add to project</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Everyone in the project will see what you add.</Trans>
          </DialogDescription>
        </DialogHeader>
        {data?.status === "unreachable" && (
          <div role="status" className="flex items-center gap-2 text-sm">
            <span className="flex-1">
              <Trans>Projects can&apos;t be reached right now</Trans>
            </span>
            <Button variant="outline" size="sm" onClick={() => mutate()}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        )}
        {creating ? (
          <NewProjectForm onCreated={add} onCancel={() => setCreating(false)} />
        ) : (
          <div className="max-h-72 overflow-y-auto">
            {projects.map((project) => (
              <button
                key={project.id}
                type="button"
                onClick={() => add(project)}
                className="block min-h-[44px] w-full truncate border-b border-border px-3 py-2.5 text-left text-sm hover:bg-accent focus:bg-accent focus:outline-none"
              >
                {project.name}
              </button>
            ))}
            <Button
              variant="ghost"
              className="mt-2 min-h-[44px] w-full justify-start"
              onClick={() => setCreating(true)}
            >
              <FolderPlusIcon aria-hidden className="mr-2 size-4" />
              <Trans>New project</Trans>
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// "Added" is said only once every copy is stored and the engine still has it.
async function watch(
  project: { id: string; name: string },
  doneMessage: string,
  failedMessage: string,
) {
  for (let i = 0; i < WATCH_LIMIT; i++) {
    await new Promise((resolve) => setTimeout(resolve, WATCH_MS));
    try {
      const response = await fetch(`/api/user/projects/${project.id}`);
      const answer = (await response.json()) as GetProjectResponse;
      if (answer.status === "ok") {
        const mine = answer.data.items.filter((item) => item.mine);
        if (mine.some((item) => item.state === "failed")) {
          toastError({ description: failedMessage });
          return;
        }
        if (mine.length > 0 && mine.every((item) => item.state === "ready")) {
          toastSuccess({ description: doneMessage, id: project.id });
          return;
        }
      }
    } catch {
      // keep waiting
    }
  }
}
