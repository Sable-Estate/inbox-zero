import type { Metadata } from "next";
import { t } from "@lingui/core/macro";
import { getBrandTitle } from "@/utils/branding";
import { initLingui } from "@/utils/i18n/server";
import { PermissionsCheck } from "@/app/(app)/[emailAccountId]/PermissionsCheck";
import { BulkArchive } from "@/app/(app)/[emailAccountId]/bulk-archive/BulkArchive";

export async function generateMetadata(): Promise<Metadata> {
  const i18n = await initLingui();
  return { title: getBrandTitle(t(i18n)`Bulk Archive`) };
}

export default async function BulkArchivePage() {
  await initLingui();
  return (
    <>
      <PermissionsCheck />
      <BulkArchive />
    </>
  );
}
