import { getOutlookAddInConfig } from "@/utils/mail-add-ins/outlook-addin-enabled";

export const dynamic = "force-dynamic";

// The only page that may be framed, and only by Outlook on the web (see
// next.config.ts). It has no visible part: Outlook loads it to run the script.
export function GET() {
  if (!getOutlookAddInConfig()) return new Response(null, { status: 404 });
  return new Response(PAGE, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Read status</title>
    <script src="https://appsforoffice.microsoft.com/lib/1/hosted/office.js"></script>
    <script src="/outlook-addin/commands.js"></script>
  </head>
  <body></body>
</html>
`;
