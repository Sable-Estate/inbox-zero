import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { isEngineOn } from "@/utils/workflows/service";

export type GetWorkflowsEnabledResponse = { enabled: boolean };

// Only the settings are read: no request goes to the engine.
export const GET = withAuth("user/workflows/enabled", async () =>
  NextResponse.json<GetWorkflowsEnabledResponse>(
    { enabled: isEngineOn() },
    { headers: { "Cache-Control": "private, no-store" } },
  ),
);
