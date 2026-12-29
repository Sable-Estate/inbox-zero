import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { WorkflowVersions } from "../../WorkflowVersions";

export default async function VersionsRoute({
  params,
}: {
  params: Promise<{ workflowId: string }>;
}) {
  await initLingui();
  const { workflowId } = await params;
  return (
    <PageWrapper>
      <WorkflowVersions workflowId={workflowId} />
    </PageWrapper>
  );
}
