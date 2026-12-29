import type { Metadata } from "next";
import { t } from "@lingui/core/macro";
import { getBrandTitle } from "@/utils/branding";
import { Trans } from "@lingui/react/macro";
import { initLingui } from "@/utils/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const i18n = await initLingui();
  return { title: getBrandTitle(t(i18n)`Contacts`) };
}

// The list is in the layout; on a phone this is all there is.
export default async function ContactsPage() {
  await initLingui();

  return (
    <div className="hidden flex-1 items-center justify-center p-6 text-sm text-muted-foreground min-[821px]:flex">
      <Trans>Choose a person to see what you have together.</Trans>
    </div>
  );
}
