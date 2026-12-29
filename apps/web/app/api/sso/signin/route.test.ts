vi.mock("@inboxzero/loops", () => ({
  createContact: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@inboxzero/transactional-email", () => ({
  createContact: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@inboxzero/tinybird", () => ({
  publishArchive: vi.fn().mockResolvedValue(undefined),
  publishDelete: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@inboxzero/tinybird-ai-analytics", () => ({
  publishAiCall: vi.fn().mockResolvedValue(undefined),
}));

// Mock the auth config
vi.mock("@/utils/auth", () => ({
  betterAuthConfig: {
    api: {
      signInSSO: vi.fn(),
    },
  },
}));

vi.mock("@/utils/oauth/login-providers", () => ({
  getEnabledLoginProviders: vi.fn(() => new Set(["sso"])),
}));

// Mock Prisma
vi.mock("@/utils/prisma", () => ({
  default: {
    ssoProvider: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { betterAuthConfig } from "@/utils/auth";
import { getEnabledLoginProviders } from "@/utils/oauth/login-providers";
import prisma from "@/utils/prisma";
import { GET } from "./route";

const mockBetterAuthConfig = vi.mocked(betterAuthConfig);
const mockGetEnabledLoginProviders = vi.mocked(getEnabledLoginProviders);

describe("SSO Signin Route", () => {
  const mockContext = { params: Promise.resolve({}) };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEnabledLoginProviders.mockReturnValue(new Set(["sso"]));
    vi.mocked(prisma.ssoProvider.findMany).mockResolvedValue([] as never);
  });

  // Helper function to create mock NextRequest with search params
  const createMockRequest = (params: {
    email?: string;
    organizationSlug?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params.email) searchParams.set("email", params.email);
    if (params.organizationSlug)
      searchParams.set("organizationSlug", params.organizationSlug);

    const url = `http://localhost/api/sso/signin?${searchParams.toString()}`;
    return new NextRequest(url);
  };

  test.each([
    ["/settings?tab=account", "/settings?tab=account"],
    ["https://external.example/path", "/accounts"],
    ["//external.example/path", "/accounts"],
  ])("validates the SSO return path %s", async (next, expected) => {
    vi.mocked(prisma.ssoProvider.findFirst).mockResolvedValue({
      providerId: "provider-1",
    } as never);
    mockBetterAuthConfig.api.signInSSO.mockResolvedValue({
      url: "https://sso.example/login",
      redirect: true,
    } as never);
    const request = createMockRequest({
      email: "user@example.com",
      organizationSlug: "test-org",
    });
    request.nextUrl.searchParams.set("next", next);
    const response = await GET(new NextRequest(request.nextUrl), mockContext);
    expect(response.status).toBe(200);
    expect(mockBetterAuthConfig.api.signInSSO).toHaveBeenCalledWith({
      body: expect.objectContaining({ callbackURL: expected }),
    });
  });

  describe("Parameter validation", () => {
    test("should return 400 when email parameter is missing", async () => {
      const request = createMockRequest({ organizationSlug: "test-org" });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(400);
      expect(responseBody.isKnownError).toBe(true);
      expect(responseBody.error.issues).toHaveLength(1);
      expect(responseBody.error.issues[0].code).toBe("invalid_type");
      expect(responseBody.error.issues[0].path).toEqual(["email"]);
    });

    test("should accept a request without an organization slug", async () => {
      vi.mocked(prisma.ssoProvider.findMany).mockResolvedValue([
        { providerId: "company-saml" },
      ] as never);
      mockBetterAuthConfig.api.signInSSO.mockResolvedValue({
        url: "https://idp.example/sso",
      } as never);

      const request = createMockRequest({ email: "user@example.com" });

      const response = await GET(request, mockContext);

      expect(response.status).toBe(200);
    });
  });

  describe("Domain-based provider lookup", () => {
    test("should return 400 when an email domain has no SSO provider", async () => {
      const request = createMockRequest({ email: "user@unknown.example" });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(400);
      expect(responseBody).toEqual({
        error: "No SSO provider found for this email domain",
        isKnownError: true,
      });
      expect(prisma.ssoProvider.findMany).toHaveBeenCalledWith({
        where: { domain: "unknown.example" },
        select: { providerId: true },
      });
      expect(prisma.ssoProvider.findFirst).not.toHaveBeenCalled();
      expect(mockBetterAuthConfig.api.signInSSO).not.toHaveBeenCalled();
    });

    test("looks the provider up by plain equality on the lowercased domain", async () => {
      const request = createMockRequest({ email: "User@ACME.com" });

      const response = await GET(request, mockContext);

      expect(response.status).toBe(400);
      // Registration stores the domain lowercased, so the lookup must not need
      // a case-insensitive match, which no plain index can serve.
      expect(prisma.ssoProvider.findMany).toHaveBeenCalledWith({
        where: { domain: "acme.com" },
        select: { providerId: true },
      });
    });

    test("should return 400 when two SSO providers claim one email domain", async () => {
      vi.mocked(prisma.ssoProvider.findMany).mockResolvedValue([
        { providerId: "provider-a" },
        { providerId: "provider-b" },
      ] as never);

      const request = createMockRequest({
        email: "user@example.com",
        organizationSlug: "test-org",
      });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(400);
      expect(responseBody).toEqual({
        error: "Multiple SSO providers are registered for this email domain",
        isKnownError: true,
      });
      // A supplied slug must not quietly pick one of the two providers.
      expect(prisma.ssoProvider.findFirst).not.toHaveBeenCalled();
      expect(mockBetterAuthConfig.api.signInSSO).not.toHaveBeenCalled();
    });

    test("should not resolve a look-alike domain by suffix", async () => {
      const request = createMockRequest({ email: "user@notexample.com" });

      const response = await GET(request, mockContext);

      expect(response.status).toBe(400);
      expect(prisma.ssoProvider.findMany).toHaveBeenCalledWith({
        where: { domain: "notexample.com" },
        select: { providerId: true },
      });
      expect(mockBetterAuthConfig.api.signInSSO).not.toHaveBeenCalled();
    });

    test("should resolve the provider from the email domain alone", async () => {
      vi.mocked(prisma.ssoProvider.findMany).mockResolvedValue([
        { providerId: "company-saml" },
      ] as never);
      mockBetterAuthConfig.api.signInSSO.mockResolvedValue({
        url: "https://idp.example/sso",
      } as never);

      const request = createMockRequest({ email: "person@company.example" });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(200);
      expect(responseBody).toEqual({
        redirectUrl: "https://idp.example/sso",
        providerId: "company-saml",
      });
      expect(prisma.ssoProvider.findFirst).not.toHaveBeenCalled();
      expect(mockBetterAuthConfig.api.signInSSO).toHaveBeenCalledWith({
        body: {
          providerId: "company-saml",
          callbackURL: "/accounts",
          email: "person@company.example",
          loginHint: "person@company.example",
        },
      });
    });

    test("should compare the domain exactly, ignoring its case", async () => {
      vi.mocked(prisma.ssoProvider.findMany).mockResolvedValue([
        { providerId: "company-saml" },
      ] as never);
      mockBetterAuthConfig.api.signInSSO.mockResolvedValue({
        url: "https://idp.example/sso",
      } as never);

      const request = createMockRequest({ email: "Person@Company.Example" });

      const response = await GET(request, mockContext);

      expect(response.status).toBe(200);
      expect(prisma.ssoProvider.findMany).toHaveBeenCalledWith({
        where: { domain: "company.example" },
        select: { providerId: true },
      });
    });

    test("should fall back to the organization slug when no provider claims the domain", async () => {
      vi.mocked(prisma.ssoProvider.findFirst).mockResolvedValue({
        providerId: "slug-provider",
      } as never);
      mockBetterAuthConfig.api.signInSSO.mockResolvedValue({
        url: "https://idp.example/sso",
      } as never);

      const request = createMockRequest({
        email: "user@example.com",
        organizationSlug: "test-org",
      });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(200);
      expect(responseBody.providerId).toBe("slug-provider");
    });
  });

  describe("Organization-based provider lookup", () => {
    test("should return 400 when SSO login is disabled", async () => {
      mockGetEnabledLoginProviders.mockReturnValue(new Set(["google"]));

      const request = createMockRequest({
        email: "user@example.com",
        organizationSlug: "test-org",
      });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(400);
      expect(responseBody).toEqual({
        error: "SSO login is not enabled",
        isKnownError: true,
      });
      expect(prisma.ssoProvider.findFirst).not.toHaveBeenCalled();
      expect(mockBetterAuthConfig.api.signInSSO).not.toHaveBeenCalled();
    });

    test("should find provider by organization slug", async () => {
      const mockSignInSSOResponse = { url: "https://sso.example.com/signin" };
      mockBetterAuthConfig.api.signInSSO.mockResolvedValue(
        mockSignInSSOResponse,
      );

      // Mock the Prisma call to return a provider
      vi.mocked(prisma.ssoProvider.findFirst).mockResolvedValue({
        providerId: "test-provider-id",
      } as any);

      const request = createMockRequest({
        email: "user@example.com",
        organizationSlug: "test-org",
      });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      // Should query Prisma for organization-based lookup
      expect(prisma.ssoProvider.findFirst).toHaveBeenCalledWith({
        where: {
          organization: {
            slug: "test-org",
          },
        },
        select: {
          providerId: true,
        },
      });

      expect(mockBetterAuthConfig.api.signInSSO).toHaveBeenCalledWith({
        body: {
          providerId: "test-provider-id",
          callbackURL: "/accounts",
          email: "user@example.com",
          loginHint: "user@example.com",
        },
      });

      expect(response.status).toBe(200);
      expect(responseBody).toEqual({
        redirectUrl: "https://sso.example.com/signin",
        providerId: "test-provider-id",
      });
    });

    test("should return 400 when organization not found", async () => {
      // Mock the ssoProvider lookup to return null (organization not found)
      vi.mocked(prisma.ssoProvider.findFirst).mockResolvedValue(null as any);

      const request = createMockRequest({
        email: "user@example.com",
        organizationSlug: "non-existent-org",
      });

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(400);
      expect(responseBody).toEqual({
        error: "No SSO provider found for this organization",
        isKnownError: true,
      });

      // Should query ssoProvider with organization relation
      expect(prisma.ssoProvider.findFirst).toHaveBeenCalledWith({
        where: {
          organization: {
            slug: "non-existent-org",
          },
        },
        select: {
          providerId: true,
        },
      });
    });
  });

  describe("Error handling", () => {
    test("should return 500 when betterAuth fails", async () => {
      const request = createMockRequest({
        email: "user@example.com",
        organizationSlug: "test-org",
      });

      // Mock Prisma to return a provider
      vi.mocked(prisma.ssoProvider.findFirst).mockResolvedValue({
        providerId: "test-provider",
      } as any);

      // Mock betterAuth to throw an error
      mockBetterAuthConfig.api.signInSSO.mockRejectedValue(
        new Error("SSO service unavailable"),
      );

      const response = await GET(request, mockContext);
      const responseBody = await response.json();

      expect(response.status).toBe(500);
      expect(responseBody).toEqual({
        error: "An unexpected error occurred",
      });
    });
  });

  describe("Logging", () => {
    // The real logger is used (never mocked), and without an Axiom token it
    // writes to console, so the console sinks are what the route hands it.
    const spyOnConsole = () => ({
      logSpy: vi.spyOn(console, "log").mockImplementation(() => {}),
      errorSpy: vi.spyOn(console, "error").mockImplementation(() => {}),
    });

    test("logs a sign-in request without the caller's email address", async () => {
      vi.mocked(prisma.ssoProvider.findMany).mockResolvedValue([
        { providerId: "company-saml" },
      ] as never);
      vi.mocked(mockBetterAuthConfig.api.signInSSO).mockResolvedValue({
        url: "https://idp.example/sso",
      } as never);

      const email = "person@company.example";
      const { logSpy, errorSpy } = spyOnConsole();
      try {
        const response = await GET(createMockRequest({ email }), mockContext);

        expect(response.status).toBe(200);
        const infoLogs = logSpy.mock.calls.flat().join("\n");
        // Assert the request really was logged, so the next line cannot pass
        // vacuously if the sink ever changes.
        expect(infoLogs).toContain("SSO sign-in requested");
        expect(infoLogs).not.toContain(email);
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        logSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    test("logs the missing-provider failure with the email domain, not the address", async () => {
      vi.mocked(prisma.ssoProvider.findFirst).mockResolvedValue(null as never);

      const email = "person@unknown.example";
      const { logSpy, errorSpy } = spyOnConsole();
      try {
        const response = await GET(
          createMockRequest({ email, organizationSlug: "test-org" }),
          mockContext,
        );

        expect(response.status).toBe(400);
        const errorLogs = errorSpy.mock.calls.flat().join("\n");
        expect(errorLogs).toContain("No SSO provider found for sign-in");
        expect(errorLogs).not.toContain(email);
        expect(errorLogs).toContain("unknown.example");
        expect(logSpy.mock.calls.flat().join("\n")).not.toContain(email);
      } finally {
        logSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });
});
