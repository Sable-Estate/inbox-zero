import { redirectToEmailAccountPath } from "@/utils/account";

export default async function TodayRedirectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await redirectToEmailAccountPath("/today", await searchParams);
}
