import type { Metadata } from "next";
import { t } from "@lingui/core/macro";
import { getBrandTitle } from "@/utils/branding";
import { initLingui } from "@/utils/i18n/server";
import { Suspense } from "react";
import { SearchScreen } from "./SearchScreen";

export async function generateMetadata(): Promise<Metadata> {
  const i18n = await initLingui();
  return { title: getBrandTitle(t(i18n)`Search`) };
}

export default async function SearchPage(props: {
  params: Promise<{ emailAccountId: string }>;
}) {
  await initLingui();
  const { emailAccountId } = await props.params;
  return (
    <Suspense>
      <SearchScreen emailAccountId={emailAccountId} />
    </Suspense>
  );
}
