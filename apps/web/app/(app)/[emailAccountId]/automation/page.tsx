import type { Metadata } from "next";
import { getBrandTitle } from "@/utils/branding";
import { Suspense } from "react";
import { t } from "@lingui/core/macro";
import Link from "next/link";
import { SparklesIcon } from "lucide-react";
import { initLingui } from "@/utils/i18n/server";
import { PermissionsCheck } from "@/app/(app)/[emailAccountId]/PermissionsCheck";
import { EmailLabelsProvider } from "@/providers/EmailLabelsProvider";
import { checkUserOwnsEmailAccount } from "@/utils/email-account";
import { AIChatButton } from "@/app/(app)/[emailAccountId]/assistant/AIChatButton";
import { AllRulesDisabledBanner } from "@/app/(app)/[emailAccountId]/assistant/AllRulesDisabledBanner";
import { Button } from "@/components/ui/button";
import { PageWrapper } from "@/components/PageWrapper";
import { PageHeader } from "@/components/PageHeader";
import { DismissibleVideoCard } from "@/components/VideoCard";
import {
  STEP_KEYS,
  getOnboardingStepHref,
} from "@/app/(app)/[emailAccountId]/onboarding/onboardingFlow";
import { AutomationTabs } from "@/app/(app)/[emailAccountId]/automation/AutomationTabs";

export async function generateMetadata(): Promise<Metadata> {
  const i18n = await initLingui();
  return { title: getBrandTitle(t(i18n)`Rules and assistant`) };
}

export const maxDuration = 300; // Applies to the actions

export default async function AutomationPage({
  params,
}: {
  params: Promise<{ emailAccountId: string }>;
}) {
  const { emailAccountId } = await params;
  await checkUserOwnsEmailAccount({ emailAccountId });

  const i18n = await initLingui();

  return (
    <EmailLabelsProvider>
      <Suspense>
        <PermissionsCheck />

        <PageWrapper>
          <div className="flex items-center justify-between">
            <div>
              <PageHeader
                title={t(i18n)`AI Assistant`}
                video={{
                  title: t(i18n)`Getting started with AI Personal Assistant`,
                  description: t(
                    i18n,
                  )`Learn how to use the AI Personal Assistant to automatically label, archive, and more.`,
                  muxPlaybackId:
                    "TYo3SIMdhg008x022H79400CxeRSiB6mLyuwHx8Szc00Rec",
                }}
              />
            </div>

            <div className="ml-4 flex items-center gap-2">
              <Button variant="outline" asChild>
                <Link
                  href={getOnboardingStepHref(emailAccountId, STEP_KEYS.LABELS)}
                >
                  {t(i18n)`Set up with a tour`}
                </Link>
              </Button>
              <AIChatButton />
            </div>
          </div>

          <AllRulesDisabledBanner />

          <DismissibleVideoCard
            className="my-4"
            icon={<SparklesIcon className="h-5 w-5" />}
            title={t(i18n)`Getting started with AI Assistant`}
            description={t(
              i18n,
            )`Learn how to use the AI Assistant to automatically label, archive, and more.`}
            muxPlaybackId="TYo3SIMdhg008x022H79400CxeRSiB6mLyuwHx8Szc00Rec"
            storageKey="ai-assistant-onboarding-video"
            videoAnalytics={{
              page: "automation",
              surface: "dismissible_card",
            }}
          />

          <AutomationTabs />
        </PageWrapper>
      </Suspense>
    </EmailLabelsProvider>
  );
}
