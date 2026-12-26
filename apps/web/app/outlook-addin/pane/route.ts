import { getOutlookAddInConfig } from "@/utils/mail-add-ins/outlook-addin-enabled";

export const dynamic = "force-dynamic";

// The only page that may be framed, and only by Outlook on the web (see
// next.config.ts). It has no visible part: Outlook loads it to run the script.
export function GET() {
  if (!getOutlookAddInConfig()) return new Response(null, { status: 404 });
  return new Response(PAGE, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": ADDIN_CACHE,
    },
  });
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Read status</title>
    <script src="https://appsforoffice.microsoft.com/lib/1/hosted/office.js"></script>
    <script src="/outlook-addin/script"></script>
  </head>
  <body></body>
</html>
`;

// The 3 seconds of the script start only once it has loaded, so a slow or down
// server must not keep Outlook from running a copy it already has.
const ADDIN_CACHE =
  "public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400";
