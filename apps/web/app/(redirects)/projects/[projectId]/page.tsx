import { redirectToEmailAccountPath } from "@/utils/account";

// The link of a project: opens in the reader's own account, after sign-in if
// needed, also with ?item= for one item.
export default async function ProjectLinkPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { projectId } = await params;
  await redirectToEmailAccountPath(
    `/projects/${encodeURIComponent(projectId)}`,
    await searchParams,
  );
}
