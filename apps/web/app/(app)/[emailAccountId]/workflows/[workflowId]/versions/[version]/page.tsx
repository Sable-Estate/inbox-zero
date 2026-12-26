import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { WorkflowVersions } from "../../../WorkflowVersions";

export default async function VersionRoute({
  params,
}: {
  params: Promise<{ workflowId: string; version: string }>;
}) {
  await initLingui();
  const { workflowId, version } = await params;
  return (
    <PageWrapper>
      <WorkflowVersions workflowId={workflowId} version={Number(version)} />
    </PageWrapper>
  );
}
