import { getOutlookAddInConfig } from "@/utils/mail-add-ins/outlook-addin-enabled";
import { buildOutlookManifest } from "@/utils/mail-add-ins/outlook-manifest";

export const dynamic = "force-dynamic";

export function GET() {
  const config = getOutlookAddInConfig();
  if (!config) return new Response(null, { status: 404 });
  return new Response(buildOutlookManifest(config), {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
