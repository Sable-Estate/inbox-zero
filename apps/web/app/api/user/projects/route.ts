import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { outcome } from "@/utils/projects/outcome";
import { listProjectsFor } from "@/utils/projects/read";

export type GetProjectsResponse = Awaited<ReturnType<typeof getProjects>>;

export const GET = withAuth("user/projects", async (request) =>
  NextResponse.json(await getProjects(request.auth.userId)),
);

function getProjects(userId: string) {
  return outcome(() => listProjectsFor(userId));
}
