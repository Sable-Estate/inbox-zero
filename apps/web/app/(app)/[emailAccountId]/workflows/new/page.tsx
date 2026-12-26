import { t } from "@lingui/core/macro";
import { PageHeader } from "@/components/PageHeader";
import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { NewWorkflow } from "../NewWorkflow";

export default async function NewWorkflowPage({
  searchParams,
}: {
  searchParams: Promise<{ output?: string; rule?: string }>;
}) {
  const i18n = await initLingui();
  const { output, rule } = await searchParams;
  return (
    <PageWrapper>
      <PageHeader title={t(i18n)`New workflow`} />
      <div className="mt-6">
        <NewWorkflow outputId={output} ruleId={rule} />
      </div>
    </PageWrapper>
  );
}
