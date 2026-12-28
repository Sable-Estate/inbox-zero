import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { EmailOtpForm } from "@/app/(landing)/login/email/EmailOtpForm";
import { auth } from "@/utils/auth";
import { getBrandTitle } from "@/utils/branding";
import { WELCOME_PATH } from "@/utils/config";
import { normalizeInternalPath } from "@/utils/path";
import { isRavenContinuePath } from "@/utils/raven/continue-path";

export const metadata: Metadata = {
  title: getBrandTitle("Sign in with email"),
};

export default async function EmailLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const callbackURL =
    normalizeInternalPath(
      typeof params.next === "string" ? params.next : undefined,
    ) ?? WELCOME_PATH;
  // The cookie copy can be 60 seconds old; the Raven hand-off reads the
  // database so an ended session is not sent on in a loop.
  const session = isRavenContinuePath(callbackURL)
    ? await auth(undefined, { writeCookies: false })
    : await auth();
  if (session?.user) redirect(callbackURL);

  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm">
        <EmailOtpForm callbackURL={callbackURL} />
      </div>
    </main>
  );
}
