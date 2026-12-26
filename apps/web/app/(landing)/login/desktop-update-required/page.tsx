import type { Metadata } from "next";
import Link from "next/link";
import { BasicLayout } from "@/components/layouts/BasicLayout";
import { ErrorPage } from "@/components/ErrorPage";
import { Button } from "@/components/ui/button";
import { BRAND_NAME } from "@/utils/branding";

// The root layout reads the landing locale header, which would skip prerender.
// This URL is English and has no request data.
export const dynamic = "force-static";

export const metadata: Metadata = {
  title: `Update ${BRAND_NAME} Desktop`,
};

export default function DesktopUpdateRequiredPage() {
  return (
    <BasicLayout>
      <ErrorPage
        title="Update the desktop app to sign in"
        description={`This version of ${BRAND_NAME} Desktop can no longer complete sign-in. Update the app, reopen it, and try signing in again. You can also sign in in the browser.`}
        button={
          <Button asChild>
            <Link href="/login">Sign in in the browser</Link>
          </Button>
        }
      />
    </BasicLayout>
  );
}
