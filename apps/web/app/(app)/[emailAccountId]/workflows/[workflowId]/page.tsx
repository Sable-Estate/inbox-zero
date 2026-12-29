import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { WorkflowPage } from "../WorkflowPage";

export default async function WorkflowRoute({
  params,
}: {
  params: Promise<{ workflowId: string }>;
}) {
  await initLingui();
  const { workflowId } = await params;
  return (
    <PageWrapper>
      <WorkflowPage workflowId={workflowId} />
    </PageWrapper>
  );
}
