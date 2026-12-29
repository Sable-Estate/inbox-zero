"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trans, useLingui } from "@lingui/react/macro";
import { useOrganizationTeam } from "@/hooks/useOrganizationTeams";
import { useOrganizationMembers } from "@/hooks/useOrganizationMembers";
import { LoadingContent } from "@/components/LoadingContent";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TypographyH3 } from "@/components/Typography";
import {
  addTeamMemberAction,
  deleteTeamAction,
  provisionTeamSpaceAction,
  removeTeamMemberAction,
  renameTeamAction,
  updateTeamMemberRoleAction,
} from "@/utils/actions/team";
import {
  SPACE_STATUS_LABEL,
  formatGb,
  runTeamAction,
} from "@/app/(app)/organization/[organizationId]/teams/teamSpace";

export function TeamDetail({
  organizationId,
  teamId,
}: {
  organizationId: string;
  teamId: string;
}) {
  const { t, i18n } = useLingui();
  const router = useRouter();
  const { data, isLoading, error, mutate } = useOrganizationTeam(
    organizationId,
    teamId,
  );
  const { data: orgMembers } = useOrganizationMembers(
    data?.canManage ? organizationId : "",
  );
  const [name, setName] = useState<string | null>(null);
  const [addId, setAddId] = useState("");

  const ids = { organizationId, teamId };
  const run = (
    action: () => Promise<{ serverError?: string } | undefined>,
    errorTitle: string,
    onDone: () => unknown = () => mutate(),
  ) => runTeamAction(action, { errorTitle, onDone });

  const onTeam = new Set(data?.members.map((member) => member.memberId));
  const candidates = (orgMembers?.members ?? []).filter(
    (member) => !onTeam.has(member.id),
  );

  return (
    <LoadingContent loading={isLoading} error={error}>
      {data && (
        <div className="space-y-8">
          <div className="flex items-center gap-3">
            <TypographyH3>{data.team.name}</TypographyH3>
            <Badge
              variant={
                data.team.spaceStatus === "FAILED" ? "destructive" : "secondary"
              }
            >
              {i18n._(SPACE_STATUS_LABEL[data.team.spaceStatus])}
            </Badge>
          </div>

          <section className="space-y-2">
            <h4 className="font-medium">
              <Trans>Raven Drive team space</Trans>
            </h4>
            <p className="text-sm text-muted-foreground">
              <Trans>Size limit: {formatGb(data.team.quotaBytes)}</Trans>
            </p>
            {data.team.spaceError && (
              <p className="text-sm text-destructive">{data.team.spaceError}</p>
            )}
            {data.canAdmin &&
              (data.team.spaceStatus === "NONE" ||
                data.team.spaceStatus === "FAILED") && (
                <Button
                  variant="outline"
                  onClick={() =>
                    run(
                      () => provisionTeamSpaceAction(ids),
                      t`Error setting up the team space`,
                    )
                  }
                >
                  <Trans>Set up team space</Trans>
                </Button>
              )}
          </section>

          {data.canManage && (
            <form
              className="flex max-w-md gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (name?.trim())
                  run(
                    () => renameTeamAction({ ...ids, name }),
                    t`Error renaming team`,
                    async () => {
                      setName(null);
                      await mutate();
                    },
                  );
              }}
            >
              <Input
                value={name ?? data.team.name}
                onChange={(event) => setName(event.target.value)}
                maxLength={100}
              />
              <Button type="submit" variant="outline" disabled={!name?.trim()}>
                <Trans>Rename</Trans>
              </Button>
            </form>
          )}

          <section className="space-y-3">
            <h4 className="font-medium">
              <Trans>Members</Trans>
            </h4>
            <ul className="divide-y rounded-md border">
              {data.members.map((member) => (
                <li
                  key={member.memberId}
                  className="flex items-center justify-between gap-4 p-3"
                >
                  <div>
                    <div className="text-sm font-medium">
                      {member.name || member.email}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {member.email}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant="secondary">
                      {member.role === "LEAD" ? (
                        <Trans>Lead</Trans>
                      ) : (
                        <Trans>Member</Trans>
                      )}
                    </Badge>
                    {data.canAdmin && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          run(
                            () =>
                              updateTeamMemberRoleAction({
                                ...ids,
                                memberId: member.memberId,
                                role:
                                  member.role === "LEAD" ? "MEMBER" : "LEAD",
                              }),
                            t`Error changing role`,
                          )
                        }
                      >
                        {member.role === "LEAD" ? (
                          <Trans>Make member</Trans>
                        ) : (
                          <Trans>Make lead</Trans>
                        )}
                      </Button>
                    )}
                    {data.canManage && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          run(
                            () =>
                              removeTeamMemberAction({
                                ...ids,
                                memberId: member.memberId,
                              }),
                            t`Error removing member`,
                          )
                        }
                      >
                        <Trans>Remove</Trans>
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>

            {data.canManage && candidates.length > 0 && (
              <div className="flex max-w-md gap-2">
                <select
                  className="h-9 flex-1 rounded-md border bg-background px-2 text-sm"
                  value={addId}
                  onChange={(event) => setAddId(event.target.value)}
                  aria-label={t`Person to add`}
                >
                  <option value="">{t`Choose a person`}</option>
                  {candidates.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.emailAccount.name || member.emailAccount.email}
                    </option>
                  ))}
                </select>
                <Button
                  disabled={!addId}
                  onClick={() =>
                    run(
                      () => addTeamMemberAction({ ...ids, memberId: addId }),
                      t`Error adding member`,
                      async () => {
                        setAddId("");
                        await mutate();
                      },
                    )
                  }
                >
                  <Trans>Add</Trans>
                </Button>
              </div>
            )}
          </section>

          {data.canAdmin && (
            <ConfirmDialog
              trigger={
                <Button variant="destructive">
                  <Trans>Delete team</Trans>
                </Button>
              }
              title={t`Delete this team?`}
              description={t`The team is removed. Its Raven Drive space and files are kept.`}
              confirmText={t`Delete team`}
              onConfirm={() =>
                run(
                  () => deleteTeamAction(ids),
                  t`Error deleting team`,
                  () => router.push(`/organization/${organizationId}/teams`),
                )
              }
            />
          )}
        </div>
      )}
    </LoadingContent>
  );
}
