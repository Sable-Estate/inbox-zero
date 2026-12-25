import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseSetCookieHeader } from "better-auth/cookies";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import prisma from "@/utils/__mocks__/prisma";
import { GET as startDesktopSignIn } from "@/app/api/mobile-auth/browser-start/route";
import { betterAuthConfig } from "@/utils/auth";
import { leadsToAiAppConnection } from "@/utils/auth/ai-app-sign-in";
import {
  samlCertificate,
  signedSamlAssertion,
} from "@/utils/auth/saml-assertion.fixture";
import { extractSSOProviderConfigFromXML } from "@/utils/sso/extract-sso-provider-config-from-xml";
import { trackDubSignUp } from "@/utils/dub";
import { startMobileSocialAuth } from "@/utils/mobile-auth/start-social";

const { origin } = vi.hoisted(() => {
  const origin = "https://app.example.com";
  Object.assign(process.env, {
    NEXT_PUBLIC_BASE_URL: origin,
    MCP_SERVER_ENABLED: "true",
    MOBILE_AUTH_ORIGIN: "exampleapp://",
    DESKTOP_AUTH_ORIGIN: "exampledesktop://",
  });
  return { origin };
});

vi.mock("@/utils/prisma");
vi.mock("@/utils/dub", () => ({
  trackDubSignUp: vi.fn(async () => {}),
}));
vi.mock("@inboxzero/loops", () => ({
  createContact: vi.fn(async () => {}),
}));
vi.mock("@inboxzero/transactional-email", () => ({
  createContact: vi.fn(async () => {}),
}));
vi.mock("@/utils/mobile-auth/oauth-code", () => ({
  createMobileAuthState: () => "mobile-state",
  storeMobileAuthState: vi.fn(),
  completeMobileAuthState: vi.fn(),
}));
vi.mock("@/utils/gmail/oauth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/gmail/oauth")>()),
  fetchGoogleOpenIdProfile: vi.fn(async () => ({
    email: "person@example.com",
    email_verified: true,
    sub: "google-person",
  })),
}));

const idp = "https://idp.example.net";
const marker = "__Secure-better-auth.ai_app_sign_in";
const websiteCallback = "/welcome";
const errorPage = "/login/error";

describe("sign-in started by an AI app", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.user.findUnique.mockResolvedValue({
      email: "person@example.com",
      mcpServerEnabled: true,
      mcpTokenVersion: 0,
    } as never);
    prisma.$transaction.mockResolvedValue([{ id: "mailbox" }] as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === `${idp}/token`) {
          return Response.json({ access_token: "token", token_type: "Bearer" });
        }
        if (url === `${idp}/userinfo`) {
          return Response.json({
            sub: "company-person",
            email: "person@example.com",
            name: "Person",
          });
        }
        throw new Error(`Unexpected request to ${url}`);
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    "google",
    "microsoft",
    "apple",
  ])("makes no account for a new person using %s", async (provider) => {
    const { browser, db, authorizeUrl } = await setup();
    const callbackURL =
      provider === "apple" ? nest(authorizeUrl, 1) : authorizeUrl;

    const location = await browser.signIn(provider, callbackURL);

    expectAccountRequired(location);
    expectNothingWritten(db);
  });

  it("carries the marker to Apple's cross-site POST callback", async () => {
    const { browser, db, authorizeUrl } = await setup();
    const state = await browser.start("apple", nest(authorizeUrl, 1));

    expect(browser.jar.get(marker)).toMatchObject({
      samesite: "none",
      secure: true,
      httponly: true,
      "max-age": 900,
    });
    const posted = await browser.send("/api/auth/callback/apple", {
      form: { code: "code", state },
      crossSite: true,
    });
    const callback = posted.headers.get("location");
    assert(callback);
    const location = (await browser.send(callback)).headers.get("location");

    expectAccountRequired(location);
    expectNothingWritten(db);
  });

  it("makes no account in a company sign-in, and does on the website", async () => {
    const { browser, db, authorizeUrl } = await setup();

    expectAccountRequired(await browser.companySignIn(authorizeUrl));
    expectNothingWritten(db);

    expect(await browser.companySignIn(websiteCallback)).toBe(websiteCallback);
    expect(db.user).toHaveLength(1);
  });

  it("makes no account in a company sign-in answered by a SAML POST", async () => {
    const { browser, db, authorizeUrl } = await setup();

    const location = await browser.samlCompanySignIn(authorizeUrl);

    expectAccountRequired(location);
    expectNothingWritten(db);
  });

  it.each([
    "oidc",
    "saml",
  ] as const)("links an existing person's mixed-case address through %s", async (protocol) => {
    const { browser, db } = await setup();
    db.user.push({
      id: "existing-person",
      email: "Person@Example.COM",
      name: "Existing Person",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const location =
      protocol === "oidc"
        ? await browser.companySignIn(websiteCallback)
        : await browser.samlCompanySignIn(websiteCallback);

    expect(location).toBe(websiteCallback);
    expect(db.user).toHaveLength(1);
    expect(db.account).toEqual([
      expect.objectContaining({ userId: "existing-person" }),
    ]);
  });

  it.each([
    "oidc",
    "saml",
  ] as const)("refuses an existing person's foreign domain through %s", async (protocol) => {
    const { browser, db } = await setup();
    db.user.push({
      id: "existing-person",
      email: "person@example.com",
      name: "Existing Person",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const provider = db.ssoProvider.find(
      ({ providerId }) =>
        providerId === (protocol === "oidc" ? "company" : "company-saml"),
    );
    assert(provider);
    provider.domain = "other.example.com";

    const location =
      protocol === "oidc"
        ? await browser.companySignIn(websiteCallback)
        : await browser.samlCompanySignIn(websiteCallback);

    expect(new URL(location!, origin).searchParams.get("error")).toBe(
      "account_not_linked",
    );
    expect(db.account).toHaveLength(0);
    expect(db.session).toHaveLength(0);
  });

  it("reaches consent after the person signs up on the website", async () => {
    const { browser, db, authorizeUrl } = await setup();
    await browser.signIn("google", authorizeUrl);

    expect(await browser.signIn("google", websiteCallback)).toBe(
      websiteCallback,
    );
    expect(db.user).toHaveLength(1);
    expect(db.account).toHaveLength(1);
    expect(trackDubSignUp).toHaveBeenCalledOnce();

    const consent = await browser.send(authorizeUrl);
    expect(consent.headers.get("location")).toContain("/mcp/consent?");
  });

  it("takes an existing person to consent, also with a second provider", async () => {
    const { browser, newBrowser, db, authorizeUrl } = await setup();
    await browser.signIn("google", websiteCallback);

    for (const provider of ["google", "apple"]) {
      const nextBrowser = newBrowser();
      const location = await nextBrowser.signIn(provider, authorizeUrl);
      expect(location).toBe(authorizeUrl);
      const consent = await nextBrowser.send(authorizeUrl);
      expect(consent.headers.get("location")).toContain("/mcp/consent?");
    }
    expect(db.user).toHaveLength(1);
    expect(db.account.map(({ provider }) => provider)).toEqual([
      "google",
      "apple",
    ]);
  });

  it("allows a website sign-up after an AI app's sign-in was left", async () => {
    const { browser, db, authorizeUrl } = await setup();
    await browser.start("google", authorizeUrl);
    expect(browser.jar.has(marker)).toBe(true);

    expect(await browser.signIn("google", websiteCallback)).toBe(
      websiteCallback,
    );
    expect(browser.jar.has(marker)).toBe(false);
    expect(db.user).toHaveLength(1);
  });

  it("ignores a changed marker", async () => {
    const { browser, db, authorizeUrl } = await setup();
    const state = await browser.start("google", authorizeUrl);
    const cookie = browser.jar.get(marker);
    assert(cookie);
    cookie.value = `9${cookie.value}`;

    expect(await browser.finish("google", state)).toBe(authorizeUrl);
    expect(db.user).toHaveLength(1);
  });

  it("ignores an expired marker the browser still sends", async () => {
    const { browser, db, authorizeUrl } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    await browser.start("google", authorizeUrl);
    const expired = browser.jar.get(marker);
    assert(expired);
    vi.setSystemTime(Date.now() + 15 * 60 * 1000);
    const state = await browser.start("google", websiteCallback);
    browser.jar.set(marker, expired);

    expect(await browser.finish("google", state)).toBe(websiteCallback);
    expect(db.user).toHaveLength(1);
  });

  it("still signs up in the mobile app after an AI app's sign-in was left", async () => {
    const { auth, browser, db, authorizeUrl } = await setup();
    vi.spyOn(betterAuthConfig, "handler").mockImplementation(auth.handler);
    await browser.start("google", authorizeUrl);

    const started = await startMobileSocialAuth({
      provider: "google",
      codeChallenge: "challenge",
      returnUrlMode: "app-link",
    });
    // The generic test provider is not a host the proxy may open.
    const opened = await browser.send(
      `/api/auth/expo-authorization-proxy?${new URLSearchParams({
        authorizationURL: "https://accounts.google.com/o/oauth2/v2/auth",
        oauthState: decodeURIComponent(started.oauthState),
      })}`,
    );
    expect(opened.status).toBe(302);

    const location = await browser.finish(
      "google",
      getState(started.authorizationURL),
    );
    expect(location).toContain("/api/mobile-auth/callback?");
    expect(location).not.toContain("error=");
    expect(db.user).toHaveLength(1);
  });

  it("still signs up in the desktop app after an AI app's sign-in was left", async () => {
    const { auth, browser, db, authorizeUrl } = await setup();
    vi.spyOn(betterAuthConfig, "handler").mockImplementation(auth.handler);
    await browser.start("google", authorizeUrl);

    const started = await startDesktopSignIn(
      new NextRequest(
        `${origin}/api/mobile-auth/browser-start?provider=google&codeChallenge=${"a".repeat(43)}`,
      ),
      { params: Promise.resolve({}) },
    );
    browser.store(started.headers);
    const authorizationUrl = started.headers.get("location");
    assert(authorizationUrl);

    const location = await browser.finish("google", getState(authorizationUrl));
    expect(location).toContain("/api/mobile-auth/callback?");
    expect(location).not.toContain("error=");
    expect(db.user).toHaveLength(1);
  });

  it("keeps an existing connection refreshing during a new sign-in", async () => {
    const { browser, authorizeUrl, clientId, verifier } = await setup();
    await browser.signIn("google", websiteCallback);
    const consent = (await browser.send(authorizeUrl)).headers.get("location");
    assert(consent);
    const approved = await browser.send("/api/auth/oauth2/consent", {
      json: {
        accept: true,
        oauth_query: new URL(consent, origin).searchParams.toString(),
      },
    });
    const code = new URL((await approved.json()).url).searchParams.get("code");
    assert(code);
    const tokens = await (
      await browser.send("/api/auth/oauth2/token", {
        form: {
          grant_type: "authorization_code",
          code,
          client_id: clientId,
          redirect_uri: "https://client.example.com/callback",
          code_verifier: verifier,
        },
      })
    ).json();

    await browser.start("google", authorizeUrl);
    const refreshed = await browser.send("/api/auth/oauth2/token", {
      form: {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: tokens.refresh_token,
      },
    });
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).access_token).toBeTruthy();
  });
});

describe("leadsToAiAppConnection", () => {
  const authorize = "/api/auth/oauth2/authorize?client_id=client";

  it.each([
    authorize,
    "/mcp/login?client_id=client",
    "/mcp/consent?client_id=client",
    `${origin}/mcp/consent`,
    nest(authorize, 1),
    nest(authorize, 5),
  ])("recognizes %s", (callbackURL) => {
    expect(leadsToAiAppConnection(callbackURL)).toBe(true);
  });

  it.each([
    undefined,
    websiteCallback,
    "/mcp/consent-help",
    "https://other.example.com/mcp/login",
    "//other.example.com/mcp/login",
    `/connect-mailbox?next=${encodeURIComponent("https://other.example.com/mcp/login")}`,
    "http://[",
    nest(authorize, 6),
  ])("does not recognize %s", (callbackURL) => {
    expect(leadsToAiAppConnection(callbackURL)).toBe(false);
  });
});

type Rows = Record<string, unknown>[];

// The app's own hooks and plugins run unchanged. Only storage and the outside
// providers are replaced.
async function setup() {
  const db: Record<string, Rows> = {
    user: [],
    session: [],
    account: [],
    verificationToken: [],
    ssoProvider: [
      {
        id: "sso-provider",
        providerId: "company",
        issuer: idp,
        domain: "example.com",
        oidcConfig: JSON.stringify({
          clientId: "client",
          clientSecret: "secret",
          skipDiscovery: true,
          authorizationEndpoint: `${idp}/authorize`,
          tokenEndpoint: `${idp}/token`,
          userInfoEndpoint: `${idp}/userinfo`,
          jwksEndpoint: `${idp}/jwks`,
        }),
      },
      createSamlProvider(),
    ],
    oauthClient: [],
    oauthResource: [],
    oauthClientResource: [],
    oauthClientAssertion: [],
    oauthConsent: [],
    oauthAccessToken: [],
    oauthRefreshToken: [],
    jwks: [],
  };
  const options = betterAuthConfig.options as BetterAuthOptions;
  const signingKey = await generateKeyPair("RS256");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${idp}/token`) {
        const idToken = await new SignJWT({
          sub: "company-person",
          email: "person@example.com",
          name: "Person",
        })
          .setProtectedHeader({ alg: "RS256", kid: "test-key" })
          .setIssuer(idp)
          .setAudience("client")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(signingKey.privateKey);
        return Response.json({
          access_token: "token",
          id_token: idToken,
          token_type: "Bearer",
        });
      }
      if (url === `${idp}/userinfo`) {
        return Response.json({
          sub: "company-person",
          email: "person@example.com",
          name: "Person",
        });
      }
      if (url === `${idp}/jwks`) {
        return Response.json({
          keys: [
            {
              ...(await exportJWK(signingKey.publicKey)),
              kid: "test-key",
              alg: "RS256",
            },
          ],
        });
      }
      throw new Error(`Unexpected request to ${url}`);
    }),
  );
  prisma.ssoProvider.findUnique.mockImplementation(async ({ where }) => {
    const provider = db.ssoProvider.find(
      ({ providerId }) => providerId === where.providerId,
    );
    return (provider ? { domain: provider.domain } : null) as never;
  });
  prisma.user.findFirst.mockImplementation(async ({ where }) => {
    const email = String(where?.email?.equals).toLowerCase();
    const user = db.user.find(
      (row) => String(row.email).toLowerCase() === email,
    );
    return (user ? { id: user.id } : null) as never;
  });
  const auth = betterAuth({
    ...options,
    advanced: {},
    rateLimit: { enabled: false },
    database: memoryAdapter(db),
    socialProviders: {},
    trustedOrigins: [...(options.trustedOrigins as string[]), idp],
    plugins: [
      ...(options.plugins ?? []),
      genericOAuth({
        config: ["google", "microsoft", "apple"].map((providerId) => ({
          providerId,
          clientId: "client",
          clientSecret: "secret",
          authorizationUrl: `${idp}/authorize`,
          getToken: async () => ({ accessToken: "token" }),
          getUserInfo: async () => ({
            id: `${providerId}-person`,
            email: "person@example.com",
            emailVerified: true,
            name: "Person",
          }),
        })),
      }),
    ],
  });
  const newBrowser = () => createBrowser(auth.handler, db);
  const browser = newBrowser();
  const registration = await browser.send("/api/auth/oauth2/register", {
    json: {
      client_name: "Test AI app",
      redirect_uris: ["https://client.example.com/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "mcp:read offline_access",
    },
  });
  expect(registration.status).toBe(201);
  const clientId = (await registration.json()).client_id as string;
  const verifier = "test-pkce-verifier-with-at-least-forty-three-characters";
  const authorizeUrl = `/api/auth/oauth2/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: "https://client.example.com/callback",
    response_type: "code",
    scope: "mcp:read offline_access",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "ai-app-state",
  })}`;
  return { auth, browser, newBrowser, db, authorizeUrl, clientId, verifier };
}

function createBrowser(
  handler: (request: Request) => Promise<Response>,
  db: Record<string, Rows>,
) {
  const jar: ReturnType<typeof parseSetCookieHeader> = new Map();

  const store = (headers: Headers) => {
    for (const setCookie of headers.getSetCookie()) {
      for (const [name, cookie] of parseSetCookieHeader(setCookie)) {
        if (cookie["max-age"] === 0) jar.delete(name);
        else jar.set(name, cookie);
      }
    }
  };
  const send = async (
    path: string,
    {
      json,
      form,
      crossSite = false,
    }: {
      json?: unknown;
      form?: Record<string, string>;
      crossSite?: boolean;
    } = {},
  ) => {
    const cookie = [...jar]
      .filter(([, { samesite }]) => !crossSite || samesite === "none")
      .map(([name, { value }]) => `${name}=${encodeURIComponent(value)}`)
      .join("; ");
    const response = await handler(
      new Request(new URL(path, origin), {
        method: json || form ? "POST" : "GET",
        headers: {
          origin: crossSite ? "https://appleid.apple.com" : origin,
          "content-type": form
            ? "application/x-www-form-urlencoded"
            : "application/json",
          ...(cookie && { cookie }),
        },
        body: form
          ? new URLSearchParams(form).toString()
          : json && JSON.stringify(json),
      }),
    );
    store(response.headers);
    return response;
  };
  const start = async (provider: string, callbackURL: string) => {
    const response = await send("/api/auth/sign-in/social", {
      json: { provider, callbackURL, errorCallbackURL: errorPage },
    });
    return getState((await response.json()).url);
  };
  const finish = async (provider: string, state: string) =>
    (
      await send(`/api/auth/callback/${provider}?code=code&state=${state}`)
    ).headers.get("location");

  return {
    jar,
    store,
    send,
    start,
    finish,
    signIn: async (provider: string, callbackURL: string) =>
      finish(provider, await start(provider, callbackURL)),
    companySignIn: async (callbackURL: string) => {
      const response = await send("/api/auth/sign-in/sso", {
        json: { providerId: "company", callbackURL },
      });
      const state = getState((await response.json()).url);
      return (
        await send(`/api/auth/sso/callback/company?code=code&state=${state}`)
      ).headers.get("location");
    },
    samlCompanySignIn: async (callbackURL: string) => {
      const response = await send("/api/auth/sign-in/sso", {
        json: { providerId: "company-saml", callbackURL },
      });
      const relayState = new URL((await response.json()).url).searchParams.get(
        "RelayState",
      );
      assert(relayState);
      return (
        await send("/api/auth/sso/saml2/sp/acs/company-saml", {
          form: {
            SAMLResponse: createSamlResponse(db),
            RelayState: relayState,
          },
        })
      ).headers.get("location");
    },
  };
}

function expectAccountRequired(location: string | null) {
  assert(location);
  const url = new URL(location, origin);
  expect(url.pathname).toBe(errorPage);
  expect(url.searchParams.get("error")).toBe("account_required");
}

function expectNothingWritten(db: Record<string, Rows>) {
  expect(db.user).toHaveLength(0);
  expect(db.account).toHaveLength(0);
  expect(db.session).toHaveLength(0);
  expect(prisma.emailAccount.upsert).not.toHaveBeenCalled();
  expect(trackDubSignUp).not.toHaveBeenCalled();
}

function createSamlProvider() {
  const providerId = "company-saml";
  const metadata = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${idp}"><md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${samlCertificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${idp}/saml"/></md:IDPSSODescriptor></md:EntityDescriptor>`;
  const config = extractSSOProviderConfigFromXML(metadata, providerId);
  return {
    id: "saml-provider",
    providerId,
    issuer: config.issuer,
    domain: "example.com",
    samlConfig: JSON.stringify({
      issuer: origin,
      entryPoint: config.entryPoint,
      cert: config.cert,
      wantAssertionsSigned: true,
      idpMetadata: { metadata },
      spMetadata: {
        metadata: config.spMetadata.replace(
          "<md:SPSSODescriptor",
          '<md:SPSSODescriptor WantAssertionsSigned="true"',
        ),
        binding: "post",
      },
    }),
  };
}

function createSamlResponse(db: Record<string, Rows>) {
  const request = db.verificationToken.find(({ identifier }) =>
    String(identifier).startsWith("saml-authn-request:"),
  );
  assert(request);
  // The stored assertion answers a fixed request ID, so give this one that ID.
  request.identifier = "saml-authn-request:_test-request";
  const acsUrl = `${origin}/api/auth/sso/saml2/sp/acs/company-saml`;
  return Buffer.from(
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_response" Version="2.0" IssueInstant="2026-01-01T00:00:00Z" Destination="${acsUrl}" InResponseTo="_test-request"><saml:Issuer>${idp}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signedSamlAssertion}</samlp:Response>`,
  ).toString("base64");
}

function getState(authorizationUrl: string) {
  const state = new URL(authorizationUrl).searchParams.get("state");
  assert(state);
  return state;
}

function nest(path: string, levels: number) {
  let nested = path;
  for (let level = 0; level < levels; level++) {
    nested = `/connect-mailbox?next=${encodeURIComponent(nested)}`;
  }
  return nested;
}
