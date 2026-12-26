import { getOutlookAddInConfig } from "@/utils/mail-add-ins/outlook-addin-enabled";

export const dynamic = "force-dynamic";

// Classic Outlook on Windows only runs the sign-in of an event-based add-in for
// domains listed here.
export function GET() {
  const config = getOutlookAddInConfig();
  if (!config) return new Response(null, { status: 404 });
  return Response.json(
    {
      allowedDomains: [config.origin],
      allowed: [`${config.origin}/outlook-addin/script`],
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
