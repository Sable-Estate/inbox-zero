"use client";

import { useProjectError } from "./useProjectError";
import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import useSWR, { useSWRConfig } from "swr";
import { parseAsString, useQueryStates } from "nuqs";
import { useAction } from "next-safe-action/hooks";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  ChevronLeftIcon,
  CopyIcon,
  MoreHorizontalIcon,
  UserPlusIcon,
} from "lucide-react";
import { SalesforcePart } from "@/components/SalesforcePart";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toastError, toastSuccess, toastUndo } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  changeProjectAction,
  deleteProjectAction,
  leaveProjectAction,
  removePersonAction,
  removeProjectItemAction,
  restorePersonAction,
  retryProjectItemAction,
  takeOverProjectAction,
  undoDeleteProjectAction,
  undoRemoveProjectItemAction,
} from "@/utils/actions/projects";
import { prefixPath } from "@/utils/path";
import { cn } from "@/utils";
import type { GetProjectOutputsResponse } from "@/app/api/user/projects/[projectId]/outputs/route";
import type { GetProjectResponse } from "@/app/api/user/projects/[projectId]/route";
import type { ProjectItemView } from "@/utils/projects/read";
import { formatWhen } from "../storage/file-list";
import { useIsPhone } from "../storage/use-is-phone";
import { ItemReader } from "./ItemReader";
import { ItemRow } from "./ItemRow";
import { PeopleTab } from "./PeopleTab";
import { AddPersonDialog, LeaveDialog, RenameDialog } from "./ProjectDialogs";
import { ProjectTag } from "./ProjectTag";

const TABS = ["everything", "emails", "files", "outputs", "people"] as const;
type Tab = (typeof TABS)[number];

export function ProjectPage({ projectId }: { projectId: string }) {
  const { t, i18n } = useLingui();
  const projectError = useProjectError();
  const router = useRouter();
  const isPhone = useIsPhone();
  const { emailAccountId } = useAccount();
  const [params, setParams] = useQueryStates({
    tab: parseAsString.withDefault("everything"),
    item: parseAsString.withDefault(""),
  });
  const tab: Tab = (TABS as readonly string[]).includes(params.tab)
    ? (params.tab as Tab)
    : "everything";
  const [addOpen, setAddOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);

  const { data, mutate } = useSWR<GetProjectResponse>(
    `/api/user/projects/${projectId}`,
    {
      refreshInterval: (latest) =>
        latest?.status === "ok" &&
        latest.data.items.some((item) => item.state === "adding")
          ? 3000
          : 0,
    },
  );
  const listHref = prefixPath(emailAccountId, "/projects");
  const { mutate: mutateGlobal } = useSWRConfig();
  const refreshList = () => mutateGlobal("/api/user/projects");

  const { execute: change } = useAction(changeProjectAction, {
    onSuccess: () => {
      mutate();
      refreshList();
    },
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  const { execute: takeOver } = useAction(takeOverProjectAction, {
    onSuccess: () => mutate(),
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  const { executeAsync: removeItem } = useAction(removeProjectItemAction);
  const { execute: undoItem } = useAction(undoRemoveProjectItemAction, {
    onSuccess: ({ data }) => {
      if (data?.restored) mutate();
      else toastError({ description: t`It is too late to undo this` });
    },
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  const { execute: retry } = useAction(retryProjectItemAction, {
    onSuccess: () => mutate(),
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  const { executeAsync: removePerson } = useAction(removePersonAction);
  const { execute: restoreMember } = useAction(restorePersonAction, {
    onSuccess: () => mutate(),
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  const { executeAsync: deleteProject } = useAction(deleteProjectAction);
  const { execute: undoDelete } = useAction(undoDeleteProjectAction, {
    onSuccess: ({ data }) => {
      if (data?.restored) {
        mutate();
        refreshList();
      } else toastError({ description: t`It is too late to undo this` });
    },
    onError: ({ error }) => toastError({ description: projectError(error) }),
  });
  const { execute: leave, isExecuting: leaving } = useAction(
    leaveProjectAction,
    {
      onSuccess: () => {
        setLeaveOpen(false);
        refreshList();
        router.push(listHref);
      },
      onError: ({ error }) => toastError({ description: projectError(error) }),
    },
  );

  const items = data?.status === "ok" ? data.data.items : [];
  const emails = useMemo(
    () => items.filter((item) => item.kind === "email"),
    [items],
  );
  const files = useMemo(
    () => items.filter((item) => item.kind === "file"),
    [items],
  );

  const header = (project?: { name: string; kind: "project" | "legal" }) => (
    <div className="flex items-center gap-2 border-b border-border px-4 py-3">
      {isPhone && (
        <Button
          asChild
          variant="ghost"
          size="icon"
          className="min-h-[44px] min-w-[44px]"
        >
          <Link href={listHref} aria-label={t`Back`}>
            <ChevronLeftIcon className="size-5" />
          </Link>
        </Button>
      )}
      {project && (
        <>
          <h2 className="min-w-0 truncate text-lg font-semibold">
            {project.name}
          </h2>
          <ProjectTag kind={project.kind} />
        </>
      )}
    </div>
  );

  if (!data)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header()}
        <p className="p-4 text-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      </div>
    );
  if (data.status === "unavailable")
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header()}
        <p className="p-4 text-sm text-muted-foreground">
          <Trans>This page isn&apos;t available</Trans>
        </p>
      </div>
    );
  if (data.status === "unreachable")
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header()}
        <div role="status" className="flex items-center gap-2 p-4 text-sm">
          <span className="flex-1">
            <Trans>Projects can&apos;t be reached right now</Trans>
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => mutate()}
            className="min-h-[44px]"
          >
            <Trans>Try again</Trans>
          </Button>
        </div>
      </div>
    );

  const project = data.data;
  const isOwner = project.ownerId === project.meId;
  const onlyMember = project.members.length <= 1;
  const openItem = params.item ? { id: params.item } : null;

  const copyLink = async () => {
    const url = new URL(`/projects/${projectId}`, window.location.origin);
    if (params.item) url.searchParams.set("item", params.item);
    await navigator.clipboard.writeText(url.toString());
    toastSuccess({ description: t`Link copied` });
  };

  const remove = async (item: ProjectItemView) => {
    const result = await removeItem({ projectId, itemId: item.id });
    if (!result?.data) {
      toastError({ description: failureOf(result, projectError) });
      return;
    }
    mutate();
    const undoId = result.data.undoId;
    if (undoId) {
      toastUndo({
        message: t`Removed from this project`,
        onUndo: () => undoItem({ projectId, undoId }),
      });
    }
  };
  const removeMember = async (personId: string, name: string) => {
    const result = await removePerson({ projectId, personId });
    if (result?.serverError || result?.validationErrors) {
      toastError({ description: failureOf(result, projectError) });
      return;
    }
    mutate();
    toastUndo({
      message: t`${name} was removed`,
      onUndo: () => restoreMember({ projectId, personId }),
    });
  };
  const deleteIt = async () => {
    const result = await deleteProject({ projectId });
    if (result?.serverError || result?.validationErrors) {
      toastError({ description: failureOf(result, projectError) });
      return;
    }
    refreshList();
    router.push(listHref);
    toastUndo({
      message: t`Project deleted`,
      onUndo: () => undoDelete({ projectId }),
    });
  };

  const rowFor = (item: ProjectItemView, indent = false) => (
    <ItemRow
      key={item.id}
      item={item}
      emailAccountId={emailAccountId}
      indent={indent}
      isPhone={isPhone}
      canRemove={item.mine || isOwner}
      onOpen={() => setParams({ item: item.id }, { history: "push" })}
      onRemove={() => remove(item)}
      onRetry={() => retry({ projectId, itemId: item.id })}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        {isPhone && (
          <Button
            asChild
            variant="ghost"
            size="icon"
            className="min-h-[44px] min-w-[44px]"
          >
            <Link href={listHref} aria-label={t`Back`}>
              <ChevronLeftIcon className="size-5" />
            </Link>
          </Button>
        )}
        <h2 className="min-w-0 flex-1 truncate text-lg font-semibold">
          {project.name}
        </h2>
        <ProjectTag kind={project.kind} />
        {project.archived && (
          <span className="text-xs text-muted-foreground">
            <Trans>Archived</Trans>
          </span>
        )}
        <div className="flex w-full items-center gap-1 min-[821px]:w-auto">
          {project.needsOwner && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => takeOver({ projectId })}
              className="min-h-[44px]"
            >
              <Trans>Take over</Trans>
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAddOpen(true)}
            className="min-h-[44px]"
          >
            <UserPlusIcon aria-hidden className="mr-1 size-4" />
            <Trans>Add a person</Trans>
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={copyLink}
            className="min-h-[44px]"
          >
            <CopyIcon aria-hidden className="mr-1 size-4" />
            <Trans>Copy link</Trans>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`More actions`}
                className="min-h-[44px] min-w-[44px]"
              >
                <MoreHorizontalIcon className="size-5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {isOwner && (
                <>
                  <DropdownMenuItem onSelect={() => setRenameOpen(true)}>
                    <Trans>Rename</Trans>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() =>
                      change({ projectId, archived: !project.archived })
                    }
                  >
                    {project.archived ? (
                      <Trans>Reopen</Trans>
                    ) : (
                      <Trans>Archive</Trans>
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={deleteIt}>
                    <Trans>Delete</Trans>
                  </DropdownMenuItem>
                </>
              )}
              {!isOwner && (
                <DropdownMenuItem
                  onSelect={() =>
                    onlyMember
                      ? leave({ projectId, takeOut: true })
                      : setLeaveOpen(true)
                  }
                >
                  {onlyMember ? <Trans>Delete</Trans> : <Trans>Leave</Trans>}
                </DropdownMenuItem>
              )}
              {isOwner && !onlyMember && (
                <DropdownMenuItem onSelect={() => setLeaveOpen(true)}>
                  <Trans>Leave</Trans>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <SalesforcePart
        endpoint={`/api/user/projects/${projectId}/salesforce`}
        asksToLink
      />

      <div
        className="flex gap-1 overflow-x-auto border-b border-border px-3"
        role="tablist"
      >
        {TABS.map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            onClick={() => setParams({ tab: value, item: null })}
            className={cn(
              "min-h-[44px] shrink-0 border-b-2 border-transparent px-3 text-sm text-muted-foreground hover:text-foreground",
              tab === value && "border-primary font-medium text-foreground",
            )}
          >
            {i18n._(TAB_LABELS[value])}
          </button>
        ))}
      </div>

      {openItem ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="px-3 pt-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setParams({ item: null }, { history: "replace" })}
              className="min-h-[44px]"
            >
              <ChevronLeftIcon aria-hidden className="mr-1 size-4" />
              <Trans>Back</Trans>
            </Button>
          </div>
          <ItemReader
            projectId={projectId}
            shareId={openItem.id}
            onOpenItem={(id) => setParams({ item: id }, { history: "push" })}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tab === "everything" &&
            (items.length === 0 ? (
              <EmptyProject />
            ) : (
              items.map((item) => rowFor(item))
            ))}
          {tab === "emails" &&
            (emails.length === 0 ? (
              <EmptyProject />
            ) : (
              <ThreadGroups emails={emails} rowFor={rowFor} />
            ))}
          {tab === "files" &&
            (files.length === 0 ? (
              <EmptyProject />
            ) : (
              files.map((item) => rowFor(item))
            ))}
          {tab === "outputs" && <OutputsTab projectId={projectId} />}
          {tab === "people" && (
            <PeopleTab
              project={project}
              isOwner={isOwner}
              onRemove={removeMember}
            />
          )}
        </div>
      )}

      <AddPersonDialog
        projectId={projectId}
        open={addOpen}
        onOpenChange={setAddOpen}
        onAdded={() => mutate()}
      />
      <RenameDialog
        key={project.name}
        projectId={projectId}
        name={project.name}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onDone={() => {
          mutate();
          refreshList();
        }}
      />
      <LeaveDialog
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        busy={leaving}
        onLeave={(takeOut) => leave({ projectId, takeOut })}
      />
    </div>
  );
}

const TAB_LABELS = {
  everything: msg`Everything`,
  emails: msg`Emails`,
  files: msg`Files`,
  outputs: msg`Outputs`,
  people: msg`People`,
};

// What a finished action says when it did not work.
function failureOf(
  result: { serverError?: string; validationErrors?: unknown } | undefined,
  projectError: ReturnType<typeof useProjectError>,
) {
  return projectError({
    serverError: result?.serverError,
    validationErrors: result?.validationErrors,
  } as Parameters<typeof projectError>[0]);
}

function EmptyProject() {
  return (
    <p className="px-4 py-8 text-sm text-muted-foreground">
      <Trans>
        Nothing here yet. Open an email or a file and choose Add to project.
      </Trans>
    </p>
  );
}

// Emails by conversation, newest first.
function ThreadGroups({
  emails,
  rowFor,
}: {
  emails: ProjectItemView[];
  rowFor: (item: ProjectItemView, indent?: boolean) => React.ReactNode;
}) {
  const groups = useMemo(() => {
    const byThread = new Map<string, ProjectItemView[]>();
    for (const email of emails) {
      const key = email.threadId ?? email.id;
      byThread.set(key, [...(byThread.get(key) ?? []), email]);
    }
    return [...byThread.values()];
  }, [emails]);
  return (
    <>
      {groups.map((group) =>
        group.length === 1 ? (
          rowFor(group[0])
        ) : (
          <div key={group[0].threadId ?? group[0].id}>
            <p className="border-b border-border bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground">
              <Trans>
                {group.length} emails · {formatWhen(group[0].sentAt)}
              </Trans>
            </p>
            {group.map((item) => rowFor(item, true))}
          </div>
        ),
      )}
    </>
  );
}

function OutputsTab({ projectId }: { projectId: string }) {
  const { data } = useSWR<GetProjectOutputsResponse>(
    `/api/user/projects/${projectId}/outputs`,
  );
  const outputs = data?.status === "ok" ? data.data : [];
  return (
    <div>
      <p className="px-4 pt-3 text-xs text-muted-foreground">
        <Trans>Only you see these</Trans>
      </p>
      {data?.status === "ok" && outputs.length === 0 && (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          <Trans>No saved outputs are based on what you added here.</Trans>
        </p>
      )}
      {outputs.map((output) => (
        <div key={output.id} className="border-b border-border px-4 py-2.5">
          <span className="block truncate text-sm font-medium">
            {output.title}
          </span>
          <span className="block text-xs text-muted-foreground">
            {formatWhen(output.madeAt)}
          </span>
        </div>
      ))}
    </div>
  );
}
