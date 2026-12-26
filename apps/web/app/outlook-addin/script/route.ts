import { readFile } from "node:fs/promises";
import path from "node:path";
import { getOutlookAddInConfig } from "@/utils/mail-add-ins/outlook-addin-enabled";

export const dynamic = "force-dynamic";

export async function GET() {
  const config = getOutlookAddInConfig();
  if (!config) return new Response(null, { status: 404 });
  const script = await readFile(
    path.join(process.cwd(), "outlook-addin/commands.js"),
    "utf8",
  );
  return new Response(
    `var RAVEN_ORIGIN = ${JSON.stringify(config.origin)};\n${script}`,
    {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": ADDIN_CACHE,
      },
    },
  );
}

// The 3 seconds of the script start only once it has loaded, so a slow or down
// server must not keep Outlook from running a copy it already has.
const ADDIN_CACHE =
  "public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400";
