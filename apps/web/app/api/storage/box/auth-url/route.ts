import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import {
  generateSignedOAuthState,
  oauthStateCookieOptions,
} from "@/utils/oauth/state";
import {
  buildStorageAuthUrl,
  isStorageProviderEnabled,
  STORAGE_STATE_COOKIE_NAME,
} from "@/utils/storage/oauth";
import type { GetStorageAuthUrlResponse } from "@/app/api/storage/dropbox/auth-url/route";
import { SafeError } from "@/utils/error";

export const GET = withEmailAccount("storage/box/auth-url", async (request) => {
  if (!isStorageProviderEnabled("box"))
    throw new SafeError("Box is not enabled", 404);
  const state = generateSignedOAuthState({
    emailAccountId: request.auth.emailAccountId,
    type: "storage",
    provider: "box",
  });
  const url = buildStorageAuthUrl({ provider: "box", state });

  const response = NextResponse.json({
    url,
  } satisfies GetStorageAuthUrlResponse);
  response.cookies.set(
    STORAGE_STATE_COOKIE_NAME,
    state,
    oauthStateCookieOptions,
  );
  return response;
});
