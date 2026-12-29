"use client";

import Link from "next/link";
import useSWR from "swr";
import { Trans } from "@lingui/react/macro";
import type { GetPersonProjectsResponse } from "@/app/api/user/people/[contactId]/projects/route";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/providers/EmailAccountProvider";
import { cn } from "@/utils";
import { prefixPath } from "@/utils/path";
import { ProjectTag } from "../projects/ProjectTag";

// Your projects with an item that has this person on it.
export function ProjectsTab({
  contactId,
  isPhone,
}: {
  contactId: string;
  isPhone: boolean;
}) {
  const { emailAccountId } = useAccount();
  const { data, mutate, isLoading } = useSWR<GetPersonProjectsResponse>(
    `/api/user/people/${encodeURIComponent(contactId)}/projects`,
    { revalidateOnFocus: false },
  );
  if (isLoading || !data)
    return (
      <p className="px-4 py-4 text-sm text-muted-foreground">
        <Trans>Loading…</Trans>
      </p>
    );
  if (data.status === "unreachable")
    return (
      <div
        role="status"
        className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-sm"
      >
        <span className="min-w-0 flex-1">
          <Trans>Contacts can&apos;t be reached right now</Trans>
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
    );
  if (data.status !== "ok")
    return (
      <p className="px-4 py-4 text-sm text-muted-foreground">
        <Trans>This page isn&apos;t available</Trans>
      </p>
    );
  if (data.data.length === 0)
    return (
      <p className="px-4 py-4 text-sm text-muted-foreground">
        <Trans>None of your projects has an item with this person.</Trans>
      </p>
    );
  return (
    <div>
      {data.data.map((project) => (
        <Link
          key={project.id}
          href={prefixPath(emailAccountId, `/projects/${project.id}`)}
          className={cn(
            "flex items-center gap-2 border-b border-border px-4 py-2.5 hover:bg-accent",
            isPhone && "min-h-[44px]",
          )}
        >
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {project.name}
          </span>
          <ProjectTag kind={project.kind} />
        </Link>
      ))}
    </div>
  );
}
