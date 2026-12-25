"use server";

import { env } from "@/env";
import {
  type SsoRegistrationBody,
  ssoRegistrationBody,
} from "@/utils/actions/sso.validation";
import { adminActionClient } from "@/utils/actions/safe-action";
import { SafeError } from "@/utils/error";
import { extractSSOProviderConfigFromXML } from "@/utils/sso/extract-sso-provider-config-from-xml";
import prisma from "@/utils/prisma";
import { validateIdpMetadata } from "@/utils/sso/validate-idp-metadata";
import { ADMIN_ROLES } from "@/utils/organizations/roles";
import { slugify } from "@/utils/string";
import { isDuplicateError } from "@/utils/prisma-helpers";

export const registerSSOProviderAction = adminActionClient
  .metadata({ name: "registerSSOProvider" })
  .inputSchema(ssoRegistrationBody)
  .action(async ({ ctx: { session }, parsedInput }) => {
    const userId = session.user.id;
    const { organizationName, organizationId, domain, providerId } =
      parsedInput;

    const providerConfig = buildProviderConfig(parsedInput);

    const existingSSOProvider = await prisma.ssoProvider.findUnique({
      where: {
        providerId: providerId,
      },
    });

    if (existingSSOProvider) {
      throw new SafeError(
        `SSO provider with ID "${providerId}" already exists`,
      );
    }

    const existingDomain = await prisma.ssoProvider.findFirst({
      where: { domain: { equals: domain, mode: "insensitive" } },
      select: { id: true },
    });
    if (existingDomain) {
      throw new SafeError("This web domain already has company sign-in.");
    }

    // Create organization
    const organizationSlug = slugify(organizationName);

    const existingOrganization = await prisma.organization.findUnique({
      where: { slug: organizationSlug },
      select: {
        id: true,
        name: true,
        slug: true,
        SsoProvider: { select: { providerId: true } },
        members: {
          where: { role: { in: ADMIN_ROLES } },
          select: { emailAccount: { select: { email: true } } },
        },
      },
    });

    if (existingOrganization) {
      if (existingOrganization.id !== organizationId) {
        throw new SafeError(
          "An organization with this name already exists. Enter its exact organization ID to attach SSO.",
        );
      }

      if (existingOrganization.SsoProvider) {
        throw new SafeError(
          "This organization already has an SSO provider configured.",
        );
      }

      // Guard against slug squatting: only attach SSO to an existing
      // organization if one of its owners/admins belongs to the SSO domain.
      const domainSuffix = `@${domain.toLowerCase()}`;
      const hasAdminOnDomain = existingOrganization.members.some((member) =>
        member.emailAccount.email.toLowerCase().endsWith(domainSuffix),
      );

      if (!hasAdminOnDomain) {
        throw new SafeError(
          `An organization with this name already exists, but none of its owners or admins have an email on "${domain}". Verify the organization before attaching SSO, or choose a different name.`,
        );
      }
    } else if (organizationId) {
      throw new SafeError(
        "The organization name does not match the supplied organization ID.",
      );
    }

    const organization =
      existingOrganization ??
      (await prisma.organization.create({
        data: {
          name: organizationName,
          slug: organizationSlug,
        },
        select: { id: true, name: true, slug: true },
      }));

    const created = await prisma.ssoProvider
      .create({
        data: {
          providerId,
          issuer: providerConfig.issuer,
          domain,
          oidcConfig: providerConfig.oidcConfig,
          samlConfig: providerConfig.samlConfig,
          userId,
          organizationId: organization.id,
        },
        select: {
          id: true,
          providerId: true,
          domain: true,
          organization: {
            select: { id: true, name: true, slug: true },
          },
        },
      })
      .catch((error: unknown) => {
        if (isDuplicateError(error, "domain")) {
          throw new SafeError("This web domain already has company sign-in.");
        }

        if (isDuplicateError(error, "organizationId")) {
          throw new SafeError(
            "This organization already has an SSO provider configured.",
          );
        }

        if (isDuplicateError(error, "providerId")) {
          throw new SafeError(
            `SSO provider with ID "${providerId}" already exists`,
          );
        }

        throw error;
      });

    return { ...created, callbackUrl: providerConfig.callbackUrl };
  });

function buildProviderConfig(body: SsoRegistrationBody): {
  issuer: string;
  oidcConfig: string | null;
  samlConfig: string | null;
  callbackUrl: string;
} {
  const callbackPath =
    body.protocol === "oidc"
      ? `/api/auth/sso/callback/${encodeURIComponent(body.providerId)}`
      : `/api/auth/sso/saml2/sp/acs/${encodeURIComponent(body.providerId)}`;

  const callbackUrl = new URL(
    callbackPath,
    env.NEXT_PUBLIC_BASE_URL,
  ).toString();

  if (body.protocol === "oidc") {
    const { oidcIssuer, oidcClientId, oidcClientSecret } = body;

    if (!oidcIssuer || !oidcClientId || !oidcClientSecret)
      throw new SafeError("Incomplete OIDC configuration.");

    return {
      issuer: oidcIssuer,
      // better-auth hydrates the authorization, token and JWKS endpoints from
      // the issuer's discovery document at sign-in.
      oidcConfig: JSON.stringify({
        issuer: oidcIssuer,
        clientId: oidcClientId,
        clientSecret: oidcClientSecret,
        pkce: true,
        scopes: ["openid", "email", "profile"],
      }),
      samlConfig: null,
      callbackUrl,
    };
  }

  const { idpMetadata, providerId } = body;

  if (!idpMetadata || !validateIdpMetadata(idpMetadata))
    throw new SafeError("Invalid IDP metadata XML.");

  const ssoConfig = extractSSOProviderConfigFromXML(idpMetadata, providerId);

  const samlConfig = {
    issuer: env.NEXT_PUBLIC_BASE_URL,
    entryPoint: ssoConfig.entryPoint,
    cert: ssoConfig.cert,
    wantAssertionsSigned: ssoConfig.wantAssertionsSigned ?? true,
    signatureAlgorithm: "sha256",
    digestAlgorithm: "sha256",
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    idpMetadata: {
      metadata: idpMetadata,
      isAssertionEncrypted: false,
    },
    spMetadata: {
      metadata: ssoConfig.spMetadata,
      binding: "post",
      isAssertionEncrypted: false,
    },
  } as const;

  return {
    issuer: ssoConfig.issuer,
    oidcConfig: null,
    samlConfig: JSON.stringify(samlConfig),
    callbackUrl,
  };
}
