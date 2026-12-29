import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { OutputDetail } from "./OutputDetail";

export default async function OutputPage({
  params,
}: {
  params: Promise<{ outputId: string }>;
}) {
  await initLingui();
  const { outputId } = await params;

  return (
    <PageWrapper>
      <OutputDetail outputId={outputId} />
    </PageWrapper>
  );
}
