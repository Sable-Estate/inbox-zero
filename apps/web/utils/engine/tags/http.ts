import { NextResponse } from "next/server";
import { EngineHttpError } from "@/utils/engine/client";

// Only a short code goes out: never a name, a title or an address.
export function engineErrorResponse(error: unknown) {
  if (error instanceof EngineHttpError && error.status === 404)
    return NextResponse.json({ error: "tag_gone" }, { status: 404 });
  return NextResponse.json({ error: "engine_unavailable" }, { status: 502 });
}
