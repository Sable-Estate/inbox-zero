import { redirectToEmailAccountPath } from "@/utils/account";

export default async function WorkflowsRedirectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await redirectToEmailAccountPath("/workflows", await searchParams);
}
