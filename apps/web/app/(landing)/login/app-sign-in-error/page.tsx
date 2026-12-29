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
  title: "App sign-in didn't finish",
};

export default function AppSignInErrorPage() {
  return (
    <BasicLayout>
      <ErrorPage
        title="App sign-in didn't finish"
        description={`Return to the app and start sign-in again. If you're using ${BRAND_NAME} Desktop and this keeps happening, install the latest version or sign in in the browser.`}
        button={
          <Button asChild>
            <Link href="/login">Sign in in the browser</Link>
          </Button>
        }
      />
    </BasicLayout>
  );
}
