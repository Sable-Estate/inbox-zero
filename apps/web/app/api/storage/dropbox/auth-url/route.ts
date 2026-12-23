import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import {
  generateSignedOAuthState,
  oauthStateCookieOptions,
} from "@/utils/oauth/state";
import {
  buildStorageAuthUrl,
  isStorageProviderEnabled,
  STORAGE_PKCE_COOKIE_NAME,
  STORAGE_STATE_COOKIE_NAME,
} from "@/utils/storage/oauth";
import { SafeError } from "@/utils/error";

export type GetStorageAuthUrlResponse = { url: string };

export const GET = withEmailAccount(
  "storage/dropbox/auth-url",
  async (request) => {
    if (!isStorageProviderEnabled("dropbox"))
      throw new SafeError("Dropbox is not enabled", 404);
    const state = generateSignedOAuthState({
      emailAccountId: request.auth.emailAccountId,
      type: "storage",
      provider: "dropbox",
    });
    const verifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto
      .createHash("sha256")
      .update(verifier)
      .digest("base64url");
    const url = buildStorageAuthUrl({
      provider: "dropbox",
      state,
      codeChallenge,
    });

    const response = NextResponse.json({
      url,
    } satisfies GetStorageAuthUrlResponse);
    response.cookies.set(
      STORAGE_STATE_COOKIE_NAME,
      state,
      oauthStateCookieOptions,
    );
    response.cookies.set(
      STORAGE_PKCE_COOKIE_NAME,
      verifier,
      oauthStateCookieOptions,
    );
    return response;
  },
);
