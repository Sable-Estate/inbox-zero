import { t } from "@lingui/core/macro";
import { PageHeader } from "@/components/PageHeader";
import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { WorkflowsList } from "./WorkflowsList";

export default async function WorkflowsPage() {
  const i18n = await initLingui();
  return (
    <PageWrapper>
      <PageHeader
        title={t(i18n)`Workflows`}
        description={t(i18n)`Steps that run for you, by hand or on a schedule.`}
      />
      <div className="mt-6 max-w-4xl">
        <WorkflowsList />
      </div>
    </PageWrapper>
  );
}
