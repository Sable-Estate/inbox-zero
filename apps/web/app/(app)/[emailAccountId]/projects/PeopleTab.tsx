"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { UserMinusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ProjectView } from "@/utils/projects/read";

export function PeopleTab({
  project,
  isOwner,
  onRemove,
}: {
  project: ProjectView;
  isOwner: boolean;
  onRemove: (personId: string, name: string) => void;
}) {
  const { t } = useLingui();
  const former = t`Former colleague`;
  return (
    <div>
      <h3 className="px-4 pt-3 pb-1 text-xs font-medium uppercase text-muted-foreground">
        <Trans>Members</Trans>
      </h3>
      {project.members.map((member) => (
        <div
          key={member.personId}
          className="flex items-center gap-2 border-b border-border px-4 py-2"
        >
          <span className="min-w-0 flex-1 truncate text-sm">
            {member.name ?? former}
            {member.personId === project.meId && (
              <span className="text-muted-foreground"> · {t`You`}</span>
            )}
          </span>
          {member.personId === project.ownerId && (
            <span className="text-xs text-muted-foreground">
              <Trans>Owner</Trans>
            </span>
          )}
          {isOwner && member.personId !== project.meId && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Remove ${member.name ?? former}`}
              onClick={() => onRemove(member.personId, member.name ?? former)}
              className="min-h-[44px] min-w-[44px]"
            >
              <UserMinusIcon className="size-4" />
            </Button>
          )}
        </div>
      ))}
      <h3 className="px-4 pt-4 pb-1 text-xs font-medium uppercase text-muted-foreground">
        <Trans>People on the emails</Trans>
      </h3>
      {project.correspondents.length === 0 && (
        <p className="px-4 py-2 text-sm text-muted-foreground">
          <Trans>Nobody yet.</Trans>
        </p>
      )}
      {project.correspondents.map((person) => (
        <div
          key={person.address}
          className="border-b border-border px-4 py-2 text-sm"
        >
          <span className="block truncate">
            {person.name ?? person.address}
          </span>
          {person.name && (
            <span className="block truncate text-xs text-muted-foreground">
              {person.address}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
