"use client";

import { useState } from "react";
import Link from "next/link";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useOrganizationTeams } from "@/hooks/useOrganizationTeams";
import { LoadingContent } from "@/components/LoadingContent";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TypographyH3 } from "@/components/Typography";
import { createTeamAction } from "@/utils/actions/team";
import {
  SPACE_STATUS_LABEL,
  formatGb,
  runTeamAction,
} from "@/app/(app)/organization/[organizationId]/teams/teamSpace";

export function Teams({ organizationId }: { organizationId: string }) {
  const { t, i18n } = useLingui();
  const { data, isLoading, error, mutate } =
    useOrganizationTeams(organizationId);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);

  return (
    <LoadingContent loading={isLoading} error={error}>
      {data && (
        <div className="space-y-6">
          <TypographyH3>
            <Trans>Teams</Trans>
          </TypographyH3>

          {data.canCreate && (
            <form
              className="flex max-w-md gap-2"
              onSubmit={async (event) => {
                event.preventDefault();
                setCreating(true);
                await runTeamAction(
                  () => createTeamAction({ organizationId, name }),
                  {
                    errorTitle: t`Error creating team`,
                    onDone: async () => {
                      setName("");
                      await mutate();
                    },
                  },
                );
                setCreating(false);
              }}
            >
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t`Team name`}
                maxLength={100}
              />
              <Button type="submit" disabled={creating || !name.trim()}>
                <Trans>Create team</Trans>
              </Button>
            </form>
          )}

          {data.teams.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <Trans>You are not on any team yet.</Trans>
            </p>
          ) : (
            <ul className="divide-y rounded-md border">
              {data.teams.map((team) => (
                <li key={team.id}>
                  <Link
                    href={`/organization/${organizationId}/teams/${team.id}`}
                    className="flex items-center justify-between gap-4 p-4 hover:bg-muted/50"
                  >
                    <div>
                      <div className="font-medium">{team.name}</div>
                      <div className="text-sm text-muted-foreground">
                        <Plural
                          value={team.memberCount}
                          one="# member"
                          other="# members"
                        />
                        {" · "}
                        {formatGb(team.quotaBytes)}
                      </div>
                    </div>
                    <Badge
                      variant={
                        team.spaceStatus === "FAILED"
                          ? "destructive"
                          : "secondary"
                      }
                    >
                      {i18n._(SPACE_STATUS_LABEL[team.spaceStatus])}
                    </Badge>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </LoadingContent>
  );
}
