import { PageWrapper } from "@/components/PageWrapper";
import { OrganizationTabs } from "@/app/(app)/organization/[organizationId]/OrganizationTabs";
import { TeamDetail } from "@/app/(app)/organization/[organizationId]/teams/[teamId]/TeamDetail";

export default async function OrgTeamPage({
  params,
}: {
  params: Promise<{ organizationId: string; teamId: string }>;
}) {
  const { organizationId, teamId } = await params;

  return (
    <PageWrapper>
      <OrganizationTabs organizationId={organizationId} />
      <div className="mt-6">
        <TeamDetail organizationId={organizationId} teamId={teamId} />
      </div>
    </PageWrapper>
  );
}
