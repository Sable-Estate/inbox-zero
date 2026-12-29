import { NextResponse } from "next/server";
import { mobileAuthCodeChallengeSchema } from "@/utils/mobile-auth/pkce";
import { withError } from "@/utils/middleware";
import { MobileSocialAuthRateLimitError } from "@/utils/mobile-auth/rate-limit-error";
import { startMobileSocialAuth } from "@/utils/mobile-auth/start-social";
import { mobileAuthProviderSchema } from "@/utils/mobile-auth/providers";
import {
  buildRavenDriveChoiceCookie,
  isRavenDriveChoiceOff,
} from "@/utils/raven-drive-choice";
import { getMobileAuthBaseUrlOrigin } from "@/utils/mobile-auth/url";

export const GET = withError("mobile-auth/browser-start", async (request) => {
  const provider = mobileAuthProviderSchema.parse(
    request.nextUrl.searchParams.get("provider"),
  );
  const codeChallenge = mobileAuthCodeChallengeSchema.safeParse(
    request.nextUrl.searchParams.get("codeChallenge"),
  );
  if (!codeChallenge.success) {
    request.logger.warn("Desktop auth start rejected", {
      reason: "invalid_code_challenge",
      provider,
    });
    const response = NextResponse.redirect(
      new URL("/login/desktop-update-required", getMobileAuthBaseUrlOrigin()),
      302,
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  const started = await startMobileSocialAuth({
    provider,
    codeChallenge: codeChallenge.data,
    returnUrlMode: "desktop-scheme",
  }).catch((error: unknown) => {
    if (error instanceof MobileSocialAuthRateLimitError)
      return error.toResponse();
    throw error;
  });
  if (started instanceof Response) return started;

  const response = NextResponse.redirect(started.authorizationURL, 302);
  // The desktop app's own window has no cookie for this browser, so this page
  // sets (or clears) the sign-up choice before the provider redirect. Without
  // the parameter an existing choice stays as it is.
  const drive = request.nextUrl.searchParams.get("drive");
  if (drive !== null) {
    response.headers.append(
      "set-cookie",
      buildRavenDriveChoiceCookie(!isRavenDriveChoiceOff(drive), {
        secure: new URL(getMobileAuthBaseUrlOrigin()).protocol === "https:",
      }),
    );
  }
  for (const cookie of started.setCookies) {
    response.headers.append("set-cookie", cookie);
  }
  response.headers.set("Cache-Control", "no-store");
  return response;
});
