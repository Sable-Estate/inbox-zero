import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { EditWorkflow } from "../../EditWorkflow";

export default async function EditWorkflowRoute({
  params,
}: {
  params: Promise<{ workflowId: string }>;
}) {
  await initLingui();
  const { workflowId } = await params;
  return (
    <PageWrapper>
      <EditWorkflow workflowId={workflowId} />
    </PageWrapper>
  );
}
