import { z } from "zod";
import { normalizeInternalPath } from "@/utils/path";
import { NextResponse } from "next/server";
import { betterAuthConfig } from "@/utils/auth";
import { SafeError } from "@/utils/error";
import { withError } from "@/utils/middleware";
import { getEnabledLoginProviders } from "@/utils/oauth/login-providers";
import prisma from "@/utils/prisma";

const getSsoSignInSchema = z.object({
  email: z.string().email(),
  organizationSlug: z.string().optional(),
});
export type GetSsoSignInParams = z.infer<typeof getSsoSignInSchema>;
export type GetSsoSignInResponse = {
  redirectUrl: string;
  providerId: string;
};

export const GET = withError("sso/signin", async (request) => {
  const { searchParams } = new URL(request.url);
  const { email, organizationSlug } = getSsoSignInSchema.parse({
    email: searchParams.get("email"),
    organizationSlug: searchParams.get("organizationSlug") ?? undefined,
  });

  const domain = email.split("@")[1]?.toLowerCase() ?? "";

  // This route is public, so the address belongs to someone who is not signed
  // in: the domain is what identifies a failing company at info, the address
  // itself stays at trace.
  request.logger.info("SSO sign-in requested", {
    organizationSlug,
    emailDomain: domain,
  });
  request.logger.trace("SSO sign-in requested", { email });

  if (!getEnabledLoginProviders().has("sso")) {
    throw new SafeError("SSO login is not enabled");
  }

  // Exact match only: a suffix match would let an attacker-registered
  // look-alike domain resolve to our provider. Registration lowercases the
  // stored domain, so equality needs no case-insensitive mode.
  const providersForDomain = await prisma.ssoProvider.findMany({
    where: { domain },
    select: { providerId: true },
  });

  if (providersForDomain.length > 1) {
    request.logger.error("Multiple SSO providers claim one email domain", {
      providerIds: providersForDomain.map((provider) => provider.providerId),
    });
    throw new SafeError(
      "Multiple SSO providers are registered for this email domain",
    );
  }

  const provider =
    providersForDomain[0] ??
    (organizationSlug
      ? await prisma.ssoProvider.findFirst({
          where: {
            organization: {
              slug: organizationSlug,
            },
          },
          select: {
            providerId: true,
          },
        })
      : null);

  if (!provider) {
    request.logger.error("No SSO provider found for sign-in", {
      emailDomain: domain,
      organizationSlug,
    });
    throw new SafeError(
      organizationSlug
        ? "No SSO provider found for this organization"
        : "No SSO provider found for this email domain",
    );
  }

  const ssoResponse = await betterAuthConfig.api.signInSSO({
    body: {
      providerId: provider.providerId,
      callbackURL:
        normalizeInternalPath(searchParams.get("next")) ?? "/accounts",
      email,
      loginHint: email,
    },
  });

  const response: GetSsoSignInResponse = {
    redirectUrl: ssoResponse.url,
    providerId: provider.providerId,
  };

  return NextResponse.json(response);
});
