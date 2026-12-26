import { createAuthMiddleware } from "better-auth/api";
import {
  SIGNED_OUT_ELSEWHERE_COOKIE,
  SIGNED_OUT_ELSEWHERE_COOKIE_OPTIONS,
} from "@/utils/config";
import { wasSignedOutElsewhere } from "@/utils/devices/signed-out-elsewhere";

// The sign-in library clears the session cookie when its row is gone, on
// every look-up (page, server action, useSession), not only on API routes
// behind our middleware. Leave the marker first so the device is still wiped.
export function signedOutMarkerPlugin() {
  return {
    id: "signed-out-elsewhere-marker",
    hooks: {
      after: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === "/get-session",
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.context.returned) return;
            const cookies = parseCookies(ctx.headers?.get("cookie"));
            if (!(await wasSignedOutElsewhere(cookies).catch(() => false))) {
              return;
            }
            ctx.setCookie(
              SIGNED_OUT_ELSEWHERE_COOKIE,
              "1",
              SIGNED_OUT_ELSEWHERE_COOKIE_OPTIONS,
            );
          }),
        },
      ],
    },
  };
}

function parseCookies(header: string | null | undefined) {
  return (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf("=");
      return { name: part.slice(0, index), value: part.slice(index + 1) };
    });
}
