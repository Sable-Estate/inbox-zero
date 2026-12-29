import { t } from "@lingui/core/macro";
import { PageHeader } from "@/components/PageHeader";
import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { OutputsList } from "./OutputsList";

export default async function OutputsPage() {
  const i18n = await initLingui();

  return (
    <PageWrapper>
      <PageHeader
        title={t(i18n)`Outputs`}
        description={t(i18n)`Answers you saved. Each one keeps its sources.`}
      />
      <div className="mt-6 max-w-4xl">
        <OutputsList />
      </div>
    </PageWrapper>
  );
}
