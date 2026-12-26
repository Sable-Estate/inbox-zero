import { Suspense } from "react";
import { ProjectPage } from "../ProjectPage";

export default async function Page({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return (
    <Suspense>
      <ProjectPage projectId={projectId} />
    </Suspense>
  );
}
