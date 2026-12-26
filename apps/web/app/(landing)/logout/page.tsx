"use client";

import { useEffect } from "react";
import { logOut } from "@/utils/user";
import { Loading } from "@/components/Loading";
import { ClientBasicLayout } from "@/components/layouts/ClientBasicLayout";

export default function LogoutPage() {
  useEffect(() => {
    logOut("/login?signedOut=1");
  }, []);

  return (
    <ClientBasicLayout>
      <Loading />
    </ClientBasicLayout>
  );
}
