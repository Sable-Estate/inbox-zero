import type { Metadata } from "next";
import { t } from "@lingui/core/macro";
import { getBrandTitle } from "@/utils/branding";
import { initLingui } from "@/utils/i18n/server";
import { TodayPage } from "@/app/(app)/[emailAccountId]/today/TodayPage";

export async function generateMetadata(): Promise<Metadata> {
  const i18n = await initLingui();
  return { title: getBrandTitle(t(i18n)`Today`) };
}

export default async function Page() {
  await initLingui();
  return <TodayPage />;
}
