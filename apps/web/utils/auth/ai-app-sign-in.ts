import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { expireCookie } from "better-auth/cookies";
import { env } from "@/env";

const MARKER_MAX_AGE_SECONDS = 15 * 60;
const MAX_NEXT_DEPTH = 5;
const SIGN_IN_START_PATHS = new Set(["/sign-in/social", "/sign-in/sso"]);
const AI_APP_PATHS = new Set([
  "/api/auth/oauth2/authorize",
  "/mcp/login",
  "/mcp/consent",
]);

/**
 * Remembers across the provider redirect whether an AI app started a sign-in.
 * It guides people to the website's sign-up and is not a security limit, since
 * anyone may sign up there. Must come before the OAuth proxy plugin, which
 * rewrites the callback address.
 */
export function aiAppSignInPlugin() {
  return {
    id: "ai-app-sign-in",
    hooks: {
      before: [
        {
          matcher: (ctx) => SIGN_IN_START_PATHS.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => {
            // Every start decides anew, so a sign-in that was left halfway
            // can't stop a later sign-up on the website.
            if (!leadsToAiAppConnection(ctx.body?.callbackURL)) {
              clearAiAppSignIn(ctx);
              return;
            }
            const cookie = getMarkerCookie(ctx);
            await ctx.setSignedCookie(
              cookie.name,
              String(Date.now() + MARKER_MAX_AGE_SECONDS * 1000),
              ctx.context.secret,
              cookie.attributes,
            );
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

export function clearAiAppSignIn(ctx: GenericEndpointContext) {
  expireCookie(ctx, getMarkerCookie(ctx));
}

export async function assertAccountNotCreatedByAiApp(
  ctx: GenericEndpointContext | null | undefined,
) {
  if (!ctx || !(await isAiAppSignIn(ctx))) return;
  throw new APIError("FORBIDDEN", {
    code: "account_required",
    message: "account_required",
  });
}

async function isAiAppSignIn(ctx: GenericEndpointContext) {
  // An ID token sign-in creates the user in the start request itself, before
  // the browser could send the cookie back.
  if (SIGN_IN_START_PATHS.has(ctx.path ?? "")) {
    return leadsToAiAppConnection(ctx.body?.callbackURL);
  }
  const expiresAt = await ctx.getSignedCookie(
    getMarkerCookie(ctx).name,
    ctx.context.secret,
  );
  return Number(expiresAt) > Date.now();
}

export function leadsToAiAppConnection(callbackURL: unknown) {
  const { origin } = new URL(env.NEXT_PUBLIC_BASE_URL);
  let target = callbackURL;
  for (let depth = 0; depth <= MAX_NEXT_DEPTH; depth++) {
    if (typeof target !== "string" || !URL.canParse(target, origin)) {
      return false;
    }
    const url = new URL(target, origin);
    if (url.origin !== origin) return false;
    if (AI_APP_PATHS.has(url.pathname)) return true;
    target = url.searchParams.get("next");
  }
  return false;
}

function getMarkerCookie(ctx: GenericEndpointContext) {
  const { secure } = ctx.context.createAuthCookie("ai_app_sign_in").attributes;
  return ctx.context.createAuthCookie("ai_app_sign_in", {
    maxAge: MARKER_MAX_AGE_SECONDS,
    // Apple and SAML answer with a cross-site POST, which only carries
    // SameSite=None cookies, and browsers accept those only when secure.
    sameSite: secure ? "none" : "lax",
  });
}
