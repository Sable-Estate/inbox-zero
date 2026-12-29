"use client";

import { useRef, useState } from "react";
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

  // The adding in progress: said "Added" only when it is really so.
  const pending = useRef<{ id: string; name: string } | null>(null);
  const { execute } = useAction(addToProjectAction, {
    onSuccess: ({ data }) => {
      const project = pending.current;
      if (project && data)
        watch(project, new Set(data.itemIds), {
          done: t`Added to ${project.name}`,
          failed: t`Couldn't be added`,
        });
    },
    onError: ({ error }) =>
      toastError({ description: getActionErrorMessage(error) }),
  });
  const add = (project: { id: string; name: string }) => {
    if (!target) return;
    toastInfo({ title: t`Adding…`, description: project.name, id: project.id });
    pending.current = project;
    execute({ projectId: project.id, target });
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

// "Added" is said only once every copy of this adding is stored and the engine
// still has it; the person's other items do not count.
export async function watch(
  project: { id: string; name: string },
  itemIds: Set<string>,
  messages: { done: string; failed: string },
  // An Undo of the adding stops the watching.
  signal?: AbortSignal,
) {
  for (let i = 0; i < WATCH_LIMIT; i++) {
    await new Promise((resolve) => setTimeout(resolve, WATCH_MS));
    if (signal?.aborted) return;
    try {
      const response = await fetch(`/api/user/projects/${project.id}`, {
        signal,
      });
      const answer = (await response.json()) as GetProjectResponse;
      if (signal?.aborted) return;
      if (answer.status !== "ok") continue;
      const these = answer.data.items.filter(
        (item) =>
          item.mine && item.itemRef !== null && itemIds.has(item.itemRef),
      );
      if (these.some((item) => item.state === "failed")) {
        toastError({ description: messages.failed });
        return;
      }
      const missing = [...itemIds].filter(
        (id) => !these.some((item) => item.itemRef === id),
      );
      if (
        missing.length === 0 &&
        these.every((item) => item.state === "ready")
      ) {
        toastSuccess({ description: messages.done, id: project.id });
        return;
      }
    } catch {
      // keep waiting
    }
  }
}
