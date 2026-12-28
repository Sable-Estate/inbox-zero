import { Suspense } from "react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { LoginForm } from "@/app/(landing)/login/LoginForm";
import { auth } from "@/utils/auth";
import { getBrandTitle } from "@/utils/branding";
import { WELCOME_PATH } from "@/utils/config";
import { normalizeInternalPath } from "@/utils/path";
import { isRavenContinuePath } from "@/utils/raven/continue-path";
import { shouldShowMcpReviewSignIn } from "@/utils/app-review-demo";
import { getPdsConfig } from "@/utils/mcp/pds";
import { getEnabledLoginProviders } from "@/utils/oauth/login-providers";

export const metadata: Metadata = {
  title: getBrandTitle("Other options"),
};

export default async function LoginOptionsPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const nextPath = normalizeInternalPath(
    typeof params.next === "string" ? params.next : undefined,
  );
  // The cookie copy can be 60 seconds old; the Raven hand-off reads the
  // database so an ended session is not sent on in a loop.
  const session = isRavenContinuePath(nextPath)
    ? await auth(undefined, { writeCookies: false })
    : await auth();
  if (session?.user) redirect(nextPath ?? WELCOME_PATH);
  const showReviewSignIn = shouldShowMcpReviewSignIn(nextPath);
  const showRavenDrive = getPdsConfig() !== null;

  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm space-y-6">
        <h1 className="text-center font-title text-2xl">Other options</h1>
        <Suspense>
          <LoginForm
            enabledProviders={Array.from(getEnabledLoginProviders())}
            useGoogleOauthEmulator={false}
            otherOptions
            showReviewSignIn={showReviewSignIn}
            showRavenDrive={showRavenDrive}
          />
        </Suspense>
      </div>
    </main>
  );
}
