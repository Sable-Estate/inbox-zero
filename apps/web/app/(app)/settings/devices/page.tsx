import type { Metadata } from "next";
import { t } from "@lingui/core/macro";
import { DevicesAndApps } from "@/app/(app)/settings/devices/DevicesAndApps";
import { PageHeader } from "@/components/PageHeader";
import { getBrandTitle } from "@/utils/branding";
import { initLingui } from "@/utils/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const i18n = await initLingui();
  return { title: getBrandTitle(t(i18n)`Devices and connected apps`) };
}

export default async function DevicesPage() {
  const i18n = await initLingui();

  return (
    <div className="content-container pb-12">
      <div className="mx-auto max-w-3xl space-y-8 pt-4">
        <PageHeader title={t(i18n)`Devices and connected apps`} />
        <DevicesAndApps />
      </div>
    </div>
  );
}
