"use client";

import { useLingui } from "@lingui/react/macro";
import { EmailAppIllustration } from "@/app/(app)/[emailAccountId]/onboarding/illustrations/EmailAppIllustration";
import { OnboardingFeatureStep } from "./OnboardingFeatureStep";
import { BRAND_NAME } from "@/utils/branding";

export function StepMailApp({ onNext }: { onNext: () => void }) {
  const { t } = useLingui();

  return (
    <OnboardingFeatureStep
      illustration={<EmailAppIllustration />}
      title={t`Want a faster inbox too?`}
      description={t`${BRAND_NAME} works in Gmail or Outlook, so you don't need to switch. If you want, use our email app on web, desktop, iPhone, and Android.`}
      onNext={onNext}
    />
  );
}
