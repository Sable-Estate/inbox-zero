import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/__mocks__/prisma";
import { registerSSOProviderAction } from "./sso";

const { mockAuth } = vi.hoisted(() => ({ mockAuth: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => import("@/__tests__/mocks/sentry-nextjs.mock"));
vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({ auth: mockAuth }));
vi.mock("@/env", () => ({
  env: {
    ADMINS: ["admin@example.com"],
    NEXT_PUBLIC_BASE_URL: "https://example.com",
    NODE_ENV: "test",
  },
}));

const IDP_METADATA = `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example.com">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
        <ds:X509Data>
          <ds:X509Certificate>MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA...</ds:X509Certificate>
        </ds:X509Data>
      </ds:KeyInfo>
    </md:KeyDescriptor>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example.com/sso"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

const input = {
  organizationName: "Acme Corp",
  providerId: "acme-saml",
  domain: "acme.com",
  protocol: "saml",
  idpMetadata: IDP_METADATA,
} as const;

const oidcInput = {
  organizationName: "Acme Corp",
  providerId: "acme-oidc",
  domain: "acme.com",
  protocol: "oidc",
  oidcIssuer: "https://idp.example.com/oidc",
  oidcClientId: "test-client-id",
  oidcClientSecret: "test-client-secret",
} as const;

const EXISTING_ORGANIZATION = {
  id: "org-existing",
  name: "Acme Corp",
  slug: "acme-corp",
  SsoProvider: null,
  members: [{ emailAccount: { email: "owner@acme.com" } }],
};

describe("registerSSOProviderAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({
      user: { id: "admin-user", email: "admin@example.com" },
    });
    prisma.ssoProvider.findUnique.mockResolvedValue(null);
    prisma.ssoProvider.findFirst.mockResolvedValue(null);
    prisma.ssoProvider.create.mockImplementation(
      async ({ data }) =>
        ({
          id: "sso-1",
          providerId: data.providerId,
          domain: data.domain,
          organization: {
            id: data.organizationId,
            name: input.organizationName,
            slug: "acme-corp",
          },
        }) as never,
    );
  });

  it.each([
    null,
    { user: { id: "basic-user", email: "basic@example.com" } },
  ])("rejects callers without application admin access: %s", async (session) => {
    mockAuth.mockResolvedValue(session);
    const result = await registerSSOProviderAction(input);
    expect(result?.serverError).toBe("Unauthorized");
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("creates a new organization when none exists with that name", async () => {
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue({
      id: "org-new",
      name: "Acme Corp",
      slug: "acme-corp",
    } as never);

    const result = await registerSSOProviderAction(input);

    expect(result?.serverError).toBeUndefined();
    expect(prisma.organization.create).toHaveBeenCalledWith({
      data: { name: "Acme Corp", slug: "acme-corp" },
      select: { id: true, name: true, slug: true },
    });
    expect(prisma.ssoProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ organizationId: "org-new" }),
      }),
    );
  });

  it("attaches the SSO provider to an existing organization without SSO", async () => {
    prisma.organization.findUnique.mockResolvedValue(
      EXISTING_ORGANIZATION as never,
    );

    const result = await registerSSOProviderAction({
      ...input,
      organizationId: "org-existing",
    });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.organization.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          members: expect.objectContaining({
            where: { role: { in: ["admin", "owner"] } },
          }),
        }),
      }),
    );
    expect(prisma.ssoProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ organizationId: "org-existing" }),
      }),
    );
  });

  it("requires the exact organization ID before attaching SSO to an existing organization", async () => {
    prisma.organization.findUnique.mockResolvedValue(
      EXISTING_ORGANIZATION as never,
    );

    const result = await registerSSOProviderAction(input);

    expect(result?.serverError).toMatch(/organization ID/i);
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("rejects a different organization ID for an existing organization", async () => {
    prisma.organization.findUnique.mockResolvedValue(
      EXISTING_ORGANIZATION as never,
    );

    const result = await registerSSOProviderAction({
      ...input,
      organizationId: "org-other",
    });

    expect(result?.serverError).toMatch(/exact organization ID/i);
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("rejects an organization ID that does not match the organization name", async () => {
    prisma.organization.findUnique.mockResolvedValue(null);

    const result = await registerSSOProviderAction({
      ...input,
      organizationId: "org-other",
    });

    expect(result?.serverError).toMatch(/does not match/i);
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("errors when the existing organization already has an SSO provider", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      ...EXISTING_ORGANIZATION,
      SsoProvider: { providerId: "existing-saml" },
    } as never);

    const result = await registerSSOProviderAction({
      ...input,
      organizationId: "org-existing",
    });

    expect(result?.serverError).toMatch(/already has an SSO provider/i);
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("returns the configured-provider error when a concurrent registration wins", async () => {
    prisma.organization.findUnique.mockResolvedValue(
      EXISTING_ORGANIZATION as never,
    );
    prisma.ssoProvider.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["organizationId"] },
      }),
    );

    const result = await registerSSOProviderAction({
      ...input,
      organizationId: "org-existing",
    });

    expect(result?.serverError).toMatch(/already has an SSO provider/i);
  });

  it("refuses to attach SSO to an existing organization when no owner/admin is on the SSO domain", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      ...EXISTING_ORGANIZATION,
      id: "org-squatted",
      members: [{ emailAccount: { email: "attacker@evil.com" } }],
    } as never);

    const result = await registerSSOProviderAction({
      ...input,
      organizationId: "org-squatted",
    });

    expect(result?.serverError).toMatch(/none of its owners or admins/i);
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("rejects a SAML registration with no IDP metadata", async () => {
    const result = await registerSSOProviderAction({
      organizationName: "Acme Corp",
      providerId: "acme-saml",
      domain: "acme.com",
      protocol: "saml",
    });

    expect(result?.validationErrors).toBeDefined();
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("rejects an OIDC registration with no client secret", async () => {
    const result = await registerSSOProviderAction({
      ...oidcInput,
      oidcClientSecret: undefined,
    });

    expect(result?.validationErrors).toBeDefined();
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("registers an OIDC provider and returns its redirect URI", async () => {
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue({
      id: "org-new",
      name: "Acme Corp",
      slug: "acme-corp",
    } as never);

    const result = await registerSSOProviderAction(oidcInput);

    expect(result?.serverError).toBeUndefined();
    expect(result?.data?.callbackUrl).toBe(
      "https://example.com/api/auth/sso/callback/acme-oidc",
    );
    expect(prisma.ssoProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          issuer: oidcInput.oidcIssuer,
          samlConfig: null,
          // Endpoints are hydrated from the issuer's discovery document at
          // sign-in, so no endpoint URL is stored here.
          oidcConfig: JSON.stringify({
            issuer: oidcInput.oidcIssuer,
            clientId: oidcInput.oidcClientId,
            clientSecret: oidcInput.oidcClientSecret,
            pkce: true,
            scopes: ["openid", "email", "profile"],
          }),
        }),
      }),
    );
  });

  it("keeps a SAML registration on the SAML callback path", async () => {
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue({
      id: "org-new",
      name: "Acme Corp",
      slug: "acme-corp",
    } as never);

    const result = await registerSSOProviderAction(input);

    expect(result?.serverError).toBeUndefined();
    expect(result?.data?.callbackUrl).toBe(
      "https://example.com/api/auth/sso/saml2/sp/acs/acme-saml",
    );
    expect(prisma.ssoProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ oidcConfig: null }),
      }),
    );
  });

  it("rejects a second registration of a domain in other capitals", async () => {
    prisma.ssoProvider.findFirst.mockResolvedValue({ id: "sso-1" } as never);

    const result = await registerSSOProviderAction({
      ...input,
      domain: "  ACME.com ",
    });

    expect(result?.serverError).toBe(
      "This web domain already has company sign-in.",
    );
    expect(prisma.ssoProvider.findFirst).toHaveBeenCalledWith({
      where: { domain: { equals: "acme.com", mode: "insensitive" } },
      select: { id: true },
    });
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("reports a concurrent domain registration", async () => {
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue({
      id: "org-new",
      name: "Acme Corp",
      slug: "acme-corp",
    } as never);
    prisma.ssoProvider.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: "ssoProvider_domain_lower_key" },
      }),
    );

    const result = await registerSSOProviderAction(input);

    expect(result?.serverError).toBe(
      "This web domain already has company sign-in.",
    );
  });

  it("stores the domain trimmed and lowercased so sign-in can match it", async () => {
    prisma.organization.findUnique.mockResolvedValue(null);
    prisma.organization.create.mockResolvedValue({
      id: "org-new",
      name: "Acme Corp",
      slug: "acme-corp",
    } as never);

    const result = await registerSSOProviderAction({
      ...input,
      domain: "  ACME.com ",
    });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.ssoProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ domain: "acme.com" }),
      }),
    );
  });

  it.each([
    "not a domain",
    "acme..com",
    "-acme.com",
    "acme-.com",
    "acme",
    "acme.com/path",
    "acme@corp.com",
  ])("rejects a malformed domain: %s", async (domain) => {
    const result = await registerSSOProviderAction({ ...input, domain });

    expect(result?.validationErrors?.fieldErrors?.domain).toBeDefined();
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it.each([
    "not-a-url",
    "idp.example.com/oidc",
    "http://idp.example.com/oidc",
    "ftp://idp.example.com/oidc",
    "https://idp.example .com/oidc",
  ])("rejects an OIDC issuer that is not an https URL: %s", async (issuer) => {
    const result = await registerSSOProviderAction({
      ...oidcInput,
      oidcIssuer: issuer,
    });

    expect(result?.validationErrors?.fieldErrors?.oidcIssuer).toBeDefined();
    expect(JSON.stringify(result?.validationErrors)).toMatch(/https|issuer/i);
    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it("reports a blank OIDC issuer as missing rather than as a bad URL", async () => {
    const result = await registerSSOProviderAction({
      ...oidcInput,
      oidcIssuer: "   ",
    });

    expect(result?.validationErrors?.fieldErrors?.oidcIssuer).toBeDefined();
    expect(JSON.stringify(result?.validationErrors)).toMatch(/required/i);
    expect(JSON.stringify(result?.validationErrors)).not.toMatch(/https/i);
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });
});
