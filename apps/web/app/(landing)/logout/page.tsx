"use client";

import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { logOut } from "@/utils/user";
import { isRavenContinuePath } from "@/utils/raven/continue-path";
import { Loading } from "@/components/Loading";
import { ClientBasicLayout } from "@/components/layouts/ClientBasicLayout";

export default function LogoutPage() {
  return (
    <ClientBasicLayout>
      <Suspense fallback={<Loading />}>
        <LogoutRedirect />
      </Suspense>
    </ClientBasicLayout>
  );
}

function LogoutRedirect() {
  const searchParams = useSearchParams();
  const next = searchParams?.get("next");

  useEffect(() => {
    // The Raven hand-off keeps its address through sign-out; every other
    // sign-out lands on the plain login page as before.
    logOut(
      isRavenContinuePath(next) && next
        ? `/login?signedOut=1&next=${encodeURIComponent(next)}`
        : "/login?signedOut=1",
    );
  }, [next]);

  return <Loading />;
}
