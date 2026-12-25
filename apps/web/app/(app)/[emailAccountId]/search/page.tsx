import { Suspense } from "react";
import { SearchScreen } from "./SearchScreen";

export default async function SearchPage(props: {
  params: Promise<{ emailAccountId: string }>;
}) {
  const { emailAccountId } = await props.params;
  return (
    <Suspense>
      <SearchScreen emailAccountId={emailAccountId} />
    </Suspense>
  );
}
