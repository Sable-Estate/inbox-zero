import { NextResponse } from "next/server";
import { env } from "@/env";
import { isSalesforceConfigured } from "@/utils/crm/salesforce/api";
import {
  SALESFORCE_PKCE_COOKIE,
  SALESFORCE_STATE_COOKIE,
  buildAuthorizationUrl,
  createPkcePair,
} from "@/utils/crm/salesforce/link";
import { SafeError } from "@/utils/error";
import { withEmailAccount } from "@/utils/middleware";
import {
  generateSignedOAuthState,
  oauthStateCookieOptions,
} from "@/utils/oauth/state";

export type GetSalesforceAuthUrlResponse = { url: string };

export const GET = withEmailAccount("salesforce/auth-url", async (request) => {
  if (!isSalesforceConfigured()) {
    throw new SafeError("Salesforce is not set up yet");
  }
  const { userId, emailAccountId } = request.auth;
  const isSandbox = request.nextUrl.searchParams.get("sandbox") === "1";

  const state = generateSignedOAuthState({
    userId,
    emailAccountId,
    isSandbox,
    type: "salesforce",
  });
  const { verifier, challenge } = createPkcePair();
  const url = buildAuthorizationUrl({
    isSandbox,
    redirectUri: `${env.NEXT_PUBLIC_BASE_URL}/api/salesforce/callback`,
    state,
    challenge,
  });

  const response = NextResponse.json<GetSalesforceAuthUrlResponse>({ url });
  response.cookies.set(SALESFORCE_STATE_COOKIE, state, oauthStateCookieOptions);
  response.cookies.set(
    SALESFORCE_PKCE_COOKIE,
    verifier,
    oauthStateCookieOptions,
  );
  return response;
});
