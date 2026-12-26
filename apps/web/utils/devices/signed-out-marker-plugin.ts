import { createAuthMiddleware } from "better-auth/api";
import {
  SIGNED_OUT_ELSEWHERE_COOKIE,
  SIGNED_OUT_ELSEWHERE_COOKIE_OPTIONS,
} from "@/utils/config";
import { findSignedOutSessionHash } from "@/utils/devices/signed-out-elsewhere";

// The sign-in library clears the session cookie when its row is gone, on
// every look-up (page, server action, useSession), not only on API routes
// behind our middleware. Leave the marker first so the device is still wiped.
// The marker goes at every sign-in and whenever a valid session is seen.
export function signedOutMarkerPlugin() {
  return {
    id: "signed-out-elsewhere-marker",
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const change = await getMarkerChange({
              returned:
                ctx.path === "/get-session" ? ctx.context.returned : null,
              newSession: ctx.context.newSession,
              cookies: parseCookies(ctx.headers?.get("cookie")),
              isSessionLookup: ctx.path === "/get-session",
            }).catch(() => null);
            if (!change) return;
            if ("clear" in change) {
              ctx.setCookie(SIGNED_OUT_ELSEWHERE_COOKIE, "", {
                ...SIGNED_OUT_ELSEWHERE_COOKIE_OPTIONS,
                maxAge: 0,
              });
              return;
            }
            ctx.setCookie(
              SIGNED_OUT_ELSEWHERE_COOKIE,
              change.set,
              SIGNED_OUT_ELSEWHERE_COOKIE_OPTIONS,
            );
          }),
        },
      ],
    },
  };
}

export async function getMarkerChange({
  returned,
  newSession,
  cookies,
  isSessionLookup = true,
}: {
  returned: unknown;
  newSession: unknown;
  cookies: { name: string; value: string }[];
  isSessionLookup?: boolean;
}): Promise<{ set: string } | { clear: true } | null> {
  const marker = cookies.find(
    (cookie) => cookie.name === SIGNED_OUT_ELSEWHERE_COOKIE,
  );
  if (newSession || (isSessionLookup && returned)) {
    return marker ? { clear: true } : null;
  }
  if (!isSessionLookup) return null;

  const hash = await findSignedOutSessionHash(cookies);
  return hash && hash !== marker?.value ? { set: hash } : null;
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
