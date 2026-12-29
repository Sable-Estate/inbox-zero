import { Suspense } from "react";
import { ContactPage } from "../ContactPage";

export default async function Page({
  params,
}: {
  params: Promise<{ contactId: string }>;
}) {
  const { contactId } = await params;
  return (
    <Suspense>
      <ContactPage contactId={contactId} />
    </Suspense>
  );
}
