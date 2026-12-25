import assert from "node:assert/strict";
import {
  createHash,
  createSign,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
} from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { AppRouteRouteModule } from "next/dist/server/route-modules/app-route/module";
import type { RouteKind } from "next/dist/server/route-kind";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { parseSetCookieHeader } from "better-auth/cookies";

vi.mock("server-only", () => ({}));
// For the app's own session lookup; better-auth keeps the real module.
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/utils/prisma");
vi.mock("@/utils/dub", () => ({ trackDubSignUp: vi.fn(async () => {}) }));
vi.mock("@inboxzero/loops", () => ({ createContact: vi.fn(async () => {}) }));
vi.mock("@inboxzero/transactional-email", () => ({
  createContact: vi.fn(async () => {}),
}));
const idpOrigin = "https://idp.example.net";
const providerId = "company-saml";
const email = "person@example.com";
const landingPage = "/welcome";
const errorPage = "/login/error";
const companyKey = createSigningKey();
const otherKey = createSigningKey();

type App = Awaited<ReturnType<typeof loadApp>>;
type Cookie = NonNullable<
  ReturnType<ReturnType<typeof parseSetCookieHeader>["get"]>
>;

describe("SAML sign-in on https", () => {
  const origin = "https://app.example.com";
  const relayCookie = "__Secure-better-auth.relay_state";
  let app: App;

  beforeAll(async () => {
    app = await loadApp(origin);
  }, 120_000);
  beforeEach(() => app.reset());

  it("signs a person in with only the cookies a cross-site POST carries", async () => {
    const browser = app.createBrowser();
    const request = await browser.startSaml();

    expect(browser.jar.get(relayCookie)).toMatchObject({
      samesite: "none",
      secure: true,
      httponly: true,
      path: "/",
      "max-age": 600,
    });
    const location = await browser.answer(request);

    expect(location).toBe(landingPage);
    expect(app.db.user).toMatchObject([{ email }]);
    expect(app.db.account).toHaveLength(1);
    expect(app.db.session).toHaveLength(1);
    expect(browser.jar.has(relayCookie)).toBe(false);
    expect(browser.jar.get("__Secure-better-auth.session_token")).toMatchObject(
      { samesite: "lax", secure: true, httponly: true },
    );
  });

  it("does not sign in without the relay state cookie", async () => {
    const browser = app.createBrowser();
    const request = await browser.startSaml();
    browser.jar.delete(relayCookie);

    expectRefused(await browser.answer(request), "invalid_state");
  });

  it.each<[string, (request: SamlRequest) => string]>([
    ["is not signed", (request) => createAnswer(request, { key: null })],
    [
      "is signed with another key",
      (request) => createAnswer(request, { key: otherKey }),
    ],
    [
      "is signed with another key but names the company's certificate",
      (request) =>
        createAnswer(request, {
          key: { ...otherKey, certificate: companyKey.certificate },
        }),
    ],
    [
      "was changed after signing",
      (request) =>
        createAnswer(request).replaceAll(email, "someone@example.com"),
    ],
  ])("refuses an answer that %s", async (_name, createXml) => {
    const browser = app.createBrowser();
    const request = await browser.startSaml();

    expectRefused(
      await browser.answer(request, { xml: createXml(request) }),
      "saml_error",
    );
  });

  it("refuses a changed relay state", async () => {
    const browser = app.createBrowser();
    const request = await browser.startSaml();

    expectRefused(
      await browser.answer(request, { relayState: `${request.relayState}x` }),
      "invalid_state",
    );
  });

  it("refuses a relay state that was already used", async () => {
    const browser = app.createBrowser();
    const first = await browser.startSaml();
    const usedCookie = browser.jar.get(relayCookie);
    assert(usedCookie);
    const xml = createAnswer(first);
    expect(await browser.answer(first, { xml })).toBe(landingPage);
    app.db.session.length = 0;
    app.db.user.length = 0;
    app.db.account.length = 0;

    // The browser dropped the cookie, so a new answer can't use the old state.
    const second = await browser.startSaml();
    expectRefused(
      await browser.answer(second, { relayState: first.relayState }),
      "invalid_state",
    );
    // Also with the old cookie put back, the same answer counts only once.
    browser.jar.set(relayCookie, usedCookie);
    expectRefused(
      await browser.answer(first, { xml }),
      "invalid_saml_response",
    );
  });

  it.each([
    ["/mcp/login?client_id=client", true],
    [landingPage, false],
  ])("answers GET /api/sso/signin for %s with the AI app marker: %s", async (next, marked) => {
    // The sso plugin's methods are missing from the inferred api type.
    const { signInSSO } = app.auth.api as unknown as Record<string, never>;
    Object.assign(app.betterAuthConfig.api, { signInSSO });
    app.prisma.ssoProvider.findMany.mockResolvedValue([
      { providerId },
    ] as never);

    const response = await runRoute(
      app.signInRoute,
      new NextRequest(
        `${origin}/api/sso/signin?${new URLSearchParams({ email, next })}`,
      ),
    );

    expect(response.status).toBe(200);
    const answered = new Map(
      response.headers
        .getSetCookie()
        .flatMap((cookie) => [...parseSetCookieHeader(cookie)]),
    );
    const crossSite = { samesite: "none", secure: true, httponly: true };
    expect(answered.get(relayCookie)).toMatchObject(crossSite);
    expect(answered.get("__Secure-better-auth.ai_app_sign_in")).toMatchObject({
      ...crossSite,
      value: marked ? expect.stringMatching(/./) : "",
      "max-age": marked ? 900 : 0,
    });
  });

  it.each([
    ["google", "/api/auth/sign-in/social", { provider: "google" }],
    ["microsoft", "/api/auth/sign-in/social", { provider: "microsoft" }],
    ["company OIDC", "/api/auth/sign-in/sso", { providerId: "company-oidc" }],
  ])("keeps the cookies of a %s sign-in as they were", async (_name, path, body) => {
    const browser = app.createBrowser();
    const response = await browser.send(path, {
      json: { ...body, callbackURL: landingPage },
    });
    expect(response.status).toBe(200);

    expect([...browser.jar.keys()]).toEqual([
      "__Secure-better-auth.oauth_state",
    ]);
    const cookie = browser.jar.get("__Secure-better-auth.oauth_state");
    assert(cookie);
    const { value, ...attributes } = cookie;
    expect(value).toBeTruthy();
    expect(attributes).toEqual({
      "max-age": 600,
      path: "/",
      httponly: true,
      secure: true,
      samesite: "lax",
    });
  });
});

describe("SAML sign-in on http localhost", () => {
  const relayCookie = "better-auth.relay_state";
  let app: App;

  beforeAll(async () => {
    app = await loadApp("http://localhost:3000");
  }, 120_000);
  beforeEach(() => app.reset());

  it("sets a cookie the browser accepts and signs in from the same site", async () => {
    const browser = app.createBrowser();
    const request = await browser.startSaml();

    const cookie = browser.jar.get(relayCookie);
    expect(cookie).toMatchObject({ samesite: "lax", httponly: true });
    expect(cookie?.secure).toBeFalsy();
    // An identity provider on another localhost port is the same site.
    expect(await browser.answer(request, { crossSite: false })).toBe(
      landingPage,
    );
    expect(app.db.session).toHaveLength(1);
  });
});

type SamlRequest = { id: string; acsUrl: string; relayState: string };
type SigningKey = { privateKey: KeyObject; certificate: string };

function expectRefused(location: string | null, error: string) {
  assert(location);
  const code = new URL(location, idpOrigin).searchParams.get("error");
  expect(code).toBe(error);
  expect(currentApp?.db.session).toHaveLength(0);
  expect(currentApp?.db.user).toHaveLength(0);
}

let currentApp: Pick<App, "db"> | undefined;

// The app's own hooks, plugins and cookie settings run unchanged, and the
// provider is saved by the real registration. Only storage is replaced.
async function loadApp(origin: string) {
  vi.resetModules();
  for (const [name, value] of Object.entries({
    NEXT_PUBLIC_BASE_URL: origin,
    ADMINS: "admin@example.com",
    SSO_LOGIN_ENABLED: "true",
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    MICROSOFT_CLIENT_ID: "microsoft-client",
    MICROSOFT_CLIENT_SECRET: "microsoft-secret",
    MCP_SERVER_ENABLED: "true",
  })) {
    vi.stubEnv(name, value);
  }
  const authModule = await import("@/utils/auth");
  const { registerSSOProviderAction } = await import("@/utils/actions/sso");
  const { default: prisma } = await import("@/utils/__mocks__/prisma");
  const { GET: signInRoute } = await import("@/app/api/sso/signin/route");

  vi.spyOn(authModule.betterAuthConfig.api, "getSession").mockResolvedValue({
    user: { id: "admin", email: "admin@example.com" },
    session: { userId: "admin" },
  } as never);

  const db: Record<string, Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verificationToken: [],
    ssoProvider: [],
    oauthClient: [],
    oauthResource: [],
    oauthClientResource: [],
    oauthClientAssertion: [],
    oauthConsent: [],
    oauthAccessToken: [],
    oauthRefreshToken: [],
    jwks: [],
  };
  const options = authModule.betterAuthConfig.options as BetterAuthOptions;
  const auth = betterAuth({
    ...options,
    advanced: {
      ...options.advanced,
      database: undefined,
      // Test runs skip the origin check by default; production does not.
      disableOriginCheck: false,
    },
    rateLimit: { enabled: false },
    database: memoryAdapter(db),
  });

  prisma.organization.findUnique.mockResolvedValue(null);
  prisma.organization.create.mockResolvedValue({ id: "company" } as never);
  prisma.ssoProvider.findUnique.mockResolvedValue(null);
  prisma.ssoProvider.create.mockResolvedValue({ id: "saml" } as never);
  const registered = await registerSSOProviderAction({
    organizationName: "Company",
    providerId,
    domain: "example.com",
    protocol: "saml",
    idpMetadata: createIdpMetadata(),
  });
  assert(registered?.data, JSON.stringify(registered));
  const saved = prisma.ssoProvider.create.mock.calls[0][0].data;
  const providers = [
    { id: "saml", ...saved },
    {
      id: "oidc",
      providerId: "company-oidc",
      issuer: idpOrigin,
      domain: "oidc.example.com",
      oidcConfig: JSON.stringify({
        clientId: "client",
        clientSecret: "secret",
        skipDiscovery: true,
        authorizationEndpoint: `${idpOrigin}/authorize`,
        tokenEndpoint: `${idpOrigin}/token`,
        jwksEndpoint: `${idpOrigin}/jwks`,
      }),
    },
  ];

  prisma.ssoProvider.findUnique.mockImplementation(
    (async ({ where }: { where: { providerId?: string } }) =>
      providers.find((provider) => provider.providerId === where.providerId) ??
      null) as never,
  );

  const createBrowser = () => {
    const jar = new Map<string, Cookie>();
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
      const secureUrl = origin.startsWith("https://");
      const cookie = [...jar]
        .filter(([, { secure }]) => secureUrl || !secure)
        // Browsers keep SameSite=None only together with Secure.
        .filter(
          ([, { samesite, secure }]) =>
            !crossSite || (samesite === "none" && secure),
        )
        .map(([name, { value }]) => `${name}=${encodeURIComponent(value)}`)
        .join("; ");
      const response = await auth.handler(
        new Request(new URL(path, origin), {
          method: json || form ? "POST" : "GET",
          headers: {
            origin: form ? idpOrigin : origin,
            "content-type": form
              ? "application/x-www-form-urlencoded"
              : "application/json",
            ...(crossSite && {
              "sec-fetch-site": "cross-site",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            }),
            ...(cookie && { cookie }),
          },
          body: form
            ? new URLSearchParams(form).toString()
            : JSON.stringify(json),
        }),
      );
      for (const setCookie of response.headers.getSetCookie()) {
        for (const [name, parsed] of parseSetCookieHeader(setCookie)) {
          if (parsed["max-age"] === 0) jar.delete(name);
          else jar.set(name, parsed);
        }
      }
      return response;
    };
    return {
      jar,
      send,
      startSaml: async () => {
        const response = await send("/api/auth/sign-in/sso", {
          json: {
            providerId,
            callbackURL: landingPage,
            errorCallbackURL: errorPage,
          },
        });
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        return readSamlRequest(body.url);
      },
      answer: async (
        request: SamlRequest,
        {
          xml = createAnswer(request),
          relayState = request.relayState,
          crossSite = true,
        }: { xml?: string; relayState?: string; crossSite?: boolean } = {},
      ) =>
        (
          await send(request.acsUrl, {
            form: {
              SAMLResponse: Buffer.from(xml).toString("base64"),
              RelayState: relayState,
            },
            crossSite,
          })
        ).headers.get("location"),
    };
  };

  return {
    auth,
    db,
    prisma,
    signInRoute,
    betterAuthConfig: authModule.betterAuthConfig,
    createBrowser,
    reset() {
      currentApp = { db };
      for (const rows of Object.values(db)) rows.length = 0;
      db.ssoProvider.push(...providers.map((provider) => ({ ...provider })));
      prisma.user.findUnique.mockResolvedValue({ email } as never);
      prisma.$transaction.mockResolvedValue([{ id: "mailbox" }] as never);
    },
  };
}

// Cookies set through next/headers join the answer only when Next.js itself
// runs the route handler.
function runRoute(GET: App["signInRoute"], request: NextRequest) {
  const page = "/api/sso/signin/route";
  const route = new AppRouteRouteModule({
    definition: {
      kind: "APP_ROUTE" as RouteKind.APP_ROUTE,
      page,
      pathname: "/api/sso/signin",
      filename: "route",
      bundlePath: "",
    },
    userland: () => ({ GET }) as never,
    distDir: "",
    relativeProjectDir: "",
    resolvedPagePath: page,
    nextConfigOutput: undefined,
  });
  return route.handle(request, {
    params: {},
    previewProps: undefined,
    renderOpts: { experimental: {} },
    sharedContext: { buildId: "test", deploymentId: "" },
  } as never);
}

function readSamlRequest(url: string): SamlRequest {
  const { searchParams } = new URL(url);
  const encoded = searchParams.get("SAMLRequest");
  const relayState = searchParams.get("RelayState");
  assert(encoded && relayState);
  const xml = inflateRawSync(Buffer.from(encoded, "base64")).toString();
  const id = xml.match(/ ID="([^"]+)"/)?.[1];
  const acsUrl = xml.match(/AssertionConsumerServiceURL="([^"]+)"/)?.[1];
  assert(id && acsUrl);
  return { id, acsUrl, relayState };
}

// Written in canonical form already, so it can be hashed and signed as it is.
function createAnswer(
  { id, acsUrl }: SamlRequest,
  { key = companyKey }: { key?: SigningKey | null } = {},
) {
  const issuedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const audience = new URL(acsUrl).origin;
  const assertionId = `_${randomUUID()}`;
  const issuer = `<saml:Issuer>${idpOrigin}</saml:Issuer>`;
  const start = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${issuedAt}" Version="2.0">${issuer}`;
  const end = `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${id}" NotOnOrAfter="${expiresAt}" Recipient="${acsUrl}"></saml:SubjectConfirmationData></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${issuedAt}" NotOnOrAfter="${expiresAt}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${issuedAt}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement></saml:Assertion>`;
  const signature = key ? signAssertion(assertionId, start + end, key) : "";
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${issuedAt}" Destination="${acsUrl}" InResponseTo="${id}">${issuer}<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${start}${signature}${end}</samlp:Response>`;
}

function signAssertion(id: string, assertion: string, key: SigningKey) {
  const digest = createHash("sha256").update(assertion).digest("base64");
  const namespace = 'xmlns:ds="http://www.w3.org/2000/09/xmldsig#"';
  const content = `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod><ds:Reference URI="#${id}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const value = createSign("RSA-SHA256")
    .update(`<ds:SignedInfo ${namespace}>${content}`)
    .sign(key.privateKey, "base64");
  return `<ds:Signature ${namespace}><ds:SignedInfo>${content}<ds:SignatureValue>${value}</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${key.certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></ds:Signature>`;
}

function createIdpMetadata() {
  return `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${idpOrigin}"><md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${companyKey.certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${idpOrigin}/saml"/></md:IDPSSODescriptor></md:EntityDescriptor>`;
}

// Node can't issue certificates, and a key kept in the repository would look
// like a credential, so each run writes its own minimal X.509 certificate.
function createSigningKey(): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const sequence = (...parts: Buffer[]) => der(0x30, ...parts);
  const sha256WithRsa = sequence(
    der(0x06, Buffer.from("2a864886f70d01010b", "hex")),
    der(0x05),
  );
  const name = sequence(
    der(
      0x31,
      sequence(
        der(0x06, Buffer.from("550403", "hex")),
        der(0x0c, Buffer.from("idp.example.net")),
      ),
    ),
  );
  const validity = sequence(
    der(0x17, Buffer.from("200101000000Z")),
    der(0x17, Buffer.from("491231235959Z")),
  );
  const content = sequence(
    der(0x02, Buffer.from([1])),
    sha256WithRsa,
    name,
    validity,
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = createSign("RSA-SHA256").update(content).sign(privateKey);
  const certificate = sequence(
    content,
    sha256WithRsa,
    der(0x03, Buffer.from([0]), signature),
  );
  return { privateKey, certificate: certificate.toString("base64") };
}

function der(tag: number, ...parts: Buffer[]) {
  const body = Buffer.concat(parts);
  const length = [body.length];
  if (body.length > 0xff) length.unshift(0x82, body.length >> 8);
  else if (body.length > 0x7f) length.unshift(0x81);
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
