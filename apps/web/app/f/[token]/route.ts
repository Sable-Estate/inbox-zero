import { after } from "next/server";
import { suppressTracing } from "@sentry/nextjs";
import { auth } from "@/utils/auth";
import { getI18nForLocale } from "@/utils/i18n/server";
import { localeFromAcceptLanguage } from "@/utils/i18n/locales";
import { getPdsShareBaseUrl } from "@/utils/mcp/pds";
import {
  providerShareUrl,
  sentFileLinkPath,
} from "@/utils/email/sent-file-link/sent-file-link";
import {
  renderSentFileLinkErrorPage,
  renderSentFileLinkPage,
} from "@/utils/email/sent-file-link/sent-file-link-page";
import {
  readSentFileLinkToken,
  recordSentFileOpening,
} from "@/utils/email/sent-file-link/sent-file-link.server";

export const dynamic = "force-dynamic";

const HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  "Content-Type": "text/html; charset=utf-8",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
};

type Context = { params: Promise<{ token?: string }> };

// Looking at the page counts nothing; only the script's POST does. The page
// needs no database, so the file opens even when it is down.
export async function GET(request: Request, context: Context) {
  const { token } = await context.params;
  const shareId =
    typeof token === "string" ? readSentFileLinkToken(token) : null;
  const language = localeFromAcceptLanguage(
    request.headers.get("accept-language"),
  );
  const i18n = getI18nForLocale(language);

  if (!shareId || !token) {
    return respond(
      request,
      renderSentFileLinkErrorPage({ i18n, language }),
      404,
    );
  }
  const html = renderSentFileLinkPage({
    i18n,
    language,
    targetUrl: providerShareUrl({
      shareBaseUrl: getPdsShareBaseUrl(),
      shareId,
    }),
    reportPath: sentFileLinkPath(token),
  });
  return respond(request, html, 200);
}

export const HEAD = GET;

export async function POST(request: Request, context: Context) {
  const { token } = await context.params;
  if (typeof token === "string") {
    const report = {
      userAgent: request.headers.get("user-agent"),
      loadedAt: new Date(),
    };
    after(() =>
      suppressTracing(async () => {
        const session = await auth(request.headers, {
          writeCookies: false,
        }).catch(() => null);
        await recordSentFileOpening({
          token,
          ...report,
          signedInUserId: session?.user?.id ?? null,
        });
      }),
    );
  }
  return new Response(null, { status: 204, headers: HEADERS });
}

function respond(request: Request, html: string, status: number) {
  return new Response(request.method === "HEAD" ? null : html, {
    status,
    headers: HEADERS,
  });
}
