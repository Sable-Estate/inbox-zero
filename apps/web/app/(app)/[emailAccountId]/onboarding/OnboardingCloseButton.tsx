"use client";

import Link from "next/link";
import { useLingui } from "@lingui/react/macro";
import { XIcon } from "lucide-react";
import { useCompleteOnboarding } from "@/app/(app)/[emailAccountId]/onboarding/useCompleteOnboarding";
import type { SignupIntent } from "@/generated/prisma/enums";

const closeClassName =
  "fixed right-4 top-4 z-50 rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground";

/** Leaving the tour counts as finishing it, so it is not offered again at every sign-in. */
export function OnboardingCloseButton({
  signupIntent,
}: {
  signupIntent: SignupIntent | null;
}) {
  const { t } = useLingui();
  const { completeAndRedirect } = useCompleteOnboarding(signupIntent);
  return (
    <button
      type="button"
      aria-label={t`Close`}
      onClick={() => completeAndRedirect()}
      className={closeClassName}
    >
      <XIcon className="size-5" />
    </button>
  );
}

export function OnboardingCloseLink({ href }: { href: string }) {
  const { t } = useLingui();
  return (
    <Link href={href} aria-label={t`Close`} className={closeClassName}>
      <XIcon className="size-5" />
    </Link>
  );
}
