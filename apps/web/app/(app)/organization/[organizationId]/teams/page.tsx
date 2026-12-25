import { PageWrapper } from "@/components/PageWrapper";
import { OrganizationTabs } from "@/app/(app)/organization/[organizationId]/OrganizationTabs";
import { Teams } from "@/app/(app)/organization/[organizationId]/teams/Teams";

export default async function OrgTeamsPage({
  params,
}: {
  params: Promise<{ organizationId: string }>;
}) {
  const { organizationId } = await params;

  return (
    <PageWrapper>
      <OrganizationTabs organizationId={organizationId} />
      <div className="mt-6">
        <Teams organizationId={organizationId} />
      </div>
    </PageWrapper>
  );
}
