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
        "Cache-Control": "no-store",
      },
    },
  );
}
