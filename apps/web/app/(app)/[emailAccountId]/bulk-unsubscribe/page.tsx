import type { Metadata } from "next";
import { t } from "@lingui/core/macro";
import { getBrandTitle } from "@/utils/branding";
import { initLingui } from "@/utils/i18n/server";
import { PermissionsCheck } from "@/app/(app)/[emailAccountId]/PermissionsCheck";
import { BulkUnsubscribe } from "./BulkUnsubscribeSection";

export async function generateMetadata(): Promise<Metadata> {
  const i18n = await initLingui();
  return { title: getBrandTitle(t(i18n)`Bulk Unsubscribe`) };
}

export const maxDuration = 180;

export default async function BulkUnsubscribePage() {
  await initLingui();
  return (
    <>
      <PermissionsCheck />
      <BulkUnsubscribe />
    </>
  );
}
