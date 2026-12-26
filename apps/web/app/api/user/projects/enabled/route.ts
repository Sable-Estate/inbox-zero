import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getProjectPerson } from "@/utils/projects/access";
import { addableSources } from "@/utils/projects/sources";
import type { EngineSource } from "@/utils/engine/types";

export type GetProjectsEnabledResponse = {
  enabled: boolean;
  // Where "Add to project" is offered.
  sources: EngineSource[];
};

// Only the server decides: engine on and the person belongs to an
// organization. Asks nothing of the engine.
export const GET = withAuth("user/projects/enabled", async (request) => {
  const person = await getProjectPerson(request.auth.userId);
  return NextResponse.json({
    enabled: Boolean(person),
    sources: person ? addableSources() : [],
  });
});
