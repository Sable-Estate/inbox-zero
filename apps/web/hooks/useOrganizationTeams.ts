import useSWR from "swr";
import type { OrganizationTeamsResponse } from "@/app/api/organizations/[organizationId]/teams/route";
import type { OrganizationTeamResponse } from "@/app/api/organizations/[organizationId]/teams/[teamId]/route";

export function useOrganizationTeams(organizationId: string) {
  return useSWR<OrganizationTeamsResponse>(
    `/api/organizations/${organizationId}/teams`,
  );
}

export function useOrganizationTeam(organizationId: string, teamId: string) {
  return useSWR<OrganizationTeamResponse>(
    `/api/organizations/${organizationId}/teams/${teamId}`,
  );
}
