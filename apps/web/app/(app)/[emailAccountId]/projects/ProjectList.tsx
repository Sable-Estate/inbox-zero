"use client";

import { useProjectError } from "./useProjectError";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NewProjectForm } from "@/components/NewProjectForm";
import { toastError, toastSuccess } from "@/components/Toast";
import { useAction } from "next-safe-action/hooks";
import { useAccount } from "@/providers/EmailAccountProvider";
import { removeLeftShareAction } from "@/utils/actions/projects";
import { prefixPath } from "@/utils/path";
import { cn } from "@/utils";
import type { GetLeftSharesResponse } from "@/app/api/user/projects/left-shares/route";
import type { GetProjectsResponse } from "@/app/api/user/projects/route";
import { ProjectTag } from "./ProjectTag";

type Filter = "all" | "project" | "legal" | "archived";

export function ProjectList({
  selectedId,
  isPhone,
}: {
  selectedId: string | null;
  isPhone: boolean;
}) {
  const { t } = useLingui();
  const projectError = useProjectError();
  const router = useRouter();
  const { emailAccountId } = useAccount();
  const [filter, setFilter] = useState<Filter>("all");
  const [creating, setCreating] = useState(false);
  const { data, mutate, isLoading } =
    useSWR<GetProjectsResponse>("/api/user/projects");
  const { data: left, mutate: mutateLeft } = useSWR<GetLeftSharesResponse>(
    "/api/user/projects/left-shares",
  );
  const { execute: removeLeft } = useAction(removeLeftShareAction, {
    onSuccess: () => {
      mutateLeft();
      toastSuccess({ description: t`Removed` });
    },
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });

  const projects = data?.status === "ok" ? data.data : [];
  const shown = projects.filter((project) => {
    if (filter === "archived") return project.archived;
    if (project.archived) return false;
    return filter === "all" || project.kind === filter;
  });
  const filters: [Filter, string][] = [
    ["all", t`All`],
    ["project", t`Projects`],
    ["legal", t`Legal cases`],
    ["archived", t`Archived`],
  ];
  const stillShared = left?.status === "ok" ? left.data : [];

  return (
    <div
      className={cn(
        "flex min-h-0 w-full flex-col border-border min-[821px]:w-[clamp(258px,32vw,400px)] min-[821px]:shrink-0 min-[821px]:border-r",
      )}
    >
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <h1 className="text-xl font-semibold">
          <Trans>Projects</Trans>
        </h1>
        <Button
          size="sm"
          onClick={() => setCreating(true)}
          className={cn(isPhone && "min-h-[44px]")}
        >
          <PlusIcon aria-hidden className="mr-1 size-4" />
          <Trans>New project</Trans>
        </Button>
      </div>
      <div className="flex gap-1 overflow-x-auto px-3 pb-2" role="tablist">
        {filters.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={filter === value}
            onClick={() => setFilter(value)}
            className={cn(
              "shrink-0 rounded-full px-3 py-1 text-sm text-muted-foreground hover:bg-accent",
              filter === value && "bg-accent font-medium text-foreground",
              isPhone && "min-h-[44px]",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {data?.status === "unreachable" && (
          <div
            role="status"
            className="flex items-center gap-2 border-y border-border bg-muted/40 px-4 py-2 text-sm"
          >
            <span className="min-w-0 flex-1">
              <Trans>Projects can&apos;t be reached right now</Trans>
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => mutate()}
              className={cn(isPhone && "min-h-[44px]")}
            >
              <Trans>Try again</Trans>
            </Button>
          </div>
        )}
        {data?.status === "ok" && shown.length === 0 && (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            <Trans>No projects here yet.</Trans>
          </p>
        )}
        {isLoading && (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            <Trans>Loading…</Trans>
          </p>
        )}
        {shown.map((project) => (
          <Link
            key={project.id}
            href={prefixPath(emailAccountId, `/projects/${project.id}`)}
            aria-current={selectedId === project.id ? "true" : undefined}
            className={cn(
              "block border-b border-border px-3 py-2.5 hover:bg-accent focus:bg-accent focus:outline-none",
              selectedId === project.id && "bg-accent",
              isPhone && "min-h-[44px]",
            )}
          >
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium">
                {project.name}
              </span>
              <ProjectTag kind={project.kind} />
            </span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              <Plural value={project.items} one="# item" other="# items" />
            </span>
          </Link>
        ))}

        {stillShared.length > 0 && (
          <div className="mt-4 border-t border-border">
            <h2 className="px-4 pt-3 text-sm font-medium">
              <Trans>Still shared by you</Trans>
            </h2>
            <p className="px-4 pb-1 text-xs text-muted-foreground">
              <Trans>
                You left these projects, but what you added is still there.
              </Trans>
            </p>
            {stillShared.map((item) => (
              <div
                key={item.shareId}
                className="flex items-center gap-2 border-b border-border px-3 py-2"
              >
                <span className="min-w-0 flex-1 truncate text-sm">
                  {item.title || t`An item`}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => removeLeft({ shareId: item.shareId })}
                  className={cn(isPhone && "min-h-[44px]")}
                >
                  <Trans>Remove</Trans>
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              <Trans>New project</Trans>
            </DialogTitle>
          </DialogHeader>
          <NewProjectForm
            onCancel={() => setCreating(false)}
            onCreated={(project) => {
              setCreating(false);
              mutate();
              router.push(
                prefixPath(emailAccountId, `/projects/${project.id}`),
              );
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
