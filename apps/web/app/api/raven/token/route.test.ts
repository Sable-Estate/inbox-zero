import { createHash, createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { verifyRavenAssertion } from "@/utils/raven/sso-assertion";
import { POST } from "./route";

const { envMock } = vi.hoisted(() => ({
  envMock: {
    RAVEN_SSO_SECRET: undefined as string | undefined,
    RAVEN_URL: undefined as string | undefined,
    AUTH_SECRET: "test-auth-secret",
    NEXTAUTH_SECRET: undefined as string | undefined,
  },
}));

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({ env: envMock }));
vi.mock("@/utils/middleware", () => ({
  withError:
    (_scope: string, handler: (req: unknown) => Promise<Response>) =>
    (req: NextRequest) =>
      handler(req),
}));

const secret = "test-secret-test-secret-test-secret-1234";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const code = "c".repeat(43);
const codeHash = createHmac("sha256", envMock.AUTH_SECRET)
  .update(`raven-code:${code}`)
  .digest("base64url");
const identifier = `raven-code:${JSON.stringify({
  userId: "user_1",
  sessionId: "sess_1",
  codeChallenge: challenge,
})}`;

const sessionRow = {
  id: "sess_1",
  userId: "user_1",
  emailOtp: false,
  emailOtpVersion: 0,
  user: {
    id: "user_1",
    email: "ada@example.test",
    name: "Ada",
    emailVerified: true,
  },
};

function signedRequest(
  raw: string,
  { key = secret, signature }: { key?: string; signature?: string } = {},
) {
  const sig =
    signature ?? createHmac("sha256", key).update(raw).digest("base64url");
  return new NextRequest("http://localhost/api/raven/token", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(raw)),
      "x-raven-signature": sig,
    },
  });
}

const call = (body: unknown, options?: Parameters<typeof signedRequest>[1]) =>
  POST(signedRequest(JSON.stringify(body), options), {
    params: Promise.resolve({}),
  });

const happyBody = { code, code_verifier: verifier };

describe("POST /api/raven/token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.RAVEN_SSO_SECRET = secret;
    envMock.RAVEN_URL = "https://raven.example.test";
    prisma.verificationToken.findUnique.mockResolvedValue({
      token: codeHash,
      identifier,
      expires: new Date(Date.now() + 30_000),
    } as never);
    prisma.verificationToken.deleteMany.mockResolvedValue({
      count: 1,
    } as never);
    prisma.session.findFirst.mockResolvedValue(sessionRow as never);
    prisma.user.findUnique.mockResolvedValue({
      scimAccessDisabled: false,
    } as never);
    prisma.account.findMany.mockResolvedValue([
      {
        provider: "google",
        providerAccountId: "google-sub-1",
        id_token: null,
        emailAccount: { email: "ada@example.test" },
      },
    ] as never);
  });

  it("is off (404) while either setting is unset", async () => {
    envMock.RAVEN_SSO_SECRET = undefined;
    expect((await call(happyBody)).status).toBe(404);
    envMock.RAVEN_SSO_SECRET = secret;
    envMock.RAVEN_URL = undefined;
    expect((await call(happyBody)).status).toBe(404);
    expect(prisma.verificationToken.findUnique).not.toHaveBeenCalled();
  });

  it("exchanges a signed code and verifier for an assertion with identities", async () => {
    const res = await call(happyBody);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["assertion"]);
    const claims = JSON.parse(
      Buffer.from(body.assertion.split(".")[0], "base64url").toString(),
    );
    expect(claims).toMatchObject({
      iss: "raven-elite",
      aud: "raven",
      sid: "sess_1",
      personId: "user_1",
      email: "ada@example.test",
      emailVerified: true,
      identities: [{ provider: "google", subject: "google-sub-1", tenant: "" }],
    });
    expect(
      verifyRavenAssertion({ token: body.assertion, secret }),
    ).toBeTruthy();
  });

  it("refuses a second use of the code", async () => {
    prisma.verificationToken.deleteMany.mockResolvedValue({
      count: 0,
    } as never);
    expect((await call(happyBody)).status).toBe(400);
    expect(await (await call(happyBody)).json()).toEqual({ error: "invalid" });
  });

  it("refuses an expired code", async () => {
    prisma.verificationToken.findUnique.mockResolvedValue({
      token: codeHash,
      identifier,
      expires: new Date(Date.now() - 1000),
    } as never);
    expect((await call(happyBody)).status).toBe(400);
    expect(prisma.verificationToken.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses a wrong verifier", async () => {
    const res = await call({ code, code_verifier: "w".repeat(43) });
    expect(res.status).toBe(400);
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a wrong or missing signature before any database read", async () => {
    for (const options of [
      { key: `${secret}x` },
      { signature: "not-the-signature" },
    ]) {
      const res = await call(happyBody, options);
      expect(res.status).toBe(400);
    }
    const raw = JSON.stringify(happyBody);
    const unsigned = new NextRequest("http://localhost/api/raven/token", {
      method: "POST",
      body: raw,
      headers: { "content-length": String(Buffer.byteLength(raw)) },
    });
    expect((await POST(unsigned, { params: Promise.resolve({}) })).status).toBe(
      400,
    );
    expect(prisma.verificationToken.findUnique).not.toHaveBeenCalled();
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a body over 16 KB before any database read", async () => {
    const raw = JSON.stringify(happyBody);
    const res = await POST(
      new NextRequest("http://localhost/api/raven/token", {
        method: "POST",
        body: raw,
        headers: {
          "content-length": String(16 * 1024 + 1),
          "x-raven-signature": createHmac("sha256", secret)
            .update(raw)
            .digest("base64url"),
        },
      }),
      { params: Promise.resolve({}) },
    );
    expect(res.status).toBe(400);
    expect(prisma.verificationToken.findUnique).not.toHaveBeenCalled();
  });

  it("refuses malformed JSON or missing fields", async () => {
    expect(
      (await POST(signedRequest("not json"), { params: Promise.resolve({}) }))
        .status,
    ).toBe(400);
    expect((await call({ code })).status).toBe(400);
    expect((await call({})).status).toBe(400);
  });

  it("refuses when the session ended after the code was made", async () => {
    prisma.session.findFirst.mockResolvedValue(null);
    expect((await call(happyBody)).status).toBe(400);
  });

  it("refuses when the person was switched off", async () => {
    prisma.user.findUnique.mockResolvedValue({
      scimAccessDisabled: true,
    } as never);
    expect((await call(happyBody)).status).toBe(400);
  });

  it("refuses when the email lost its verified mark", async () => {
    prisma.session.findFirst.mockResolvedValue({
      ...sessionRow,
      user: { ...sessionRow.user, emailVerified: false },
    } as never);
    expect((await call(happyBody)).status).toBe(400);
  });

  it("refuses an email-code session once email codes are switched off", async () => {
    prisma.session.findFirst
      .mockResolvedValueOnce({ ...sessionRow, emailOtp: true } as never)
      .mockResolvedValueOnce(null);
    expect((await call(happyBody)).status).toBe(400);
  });

  it("accepts an email-code session while email codes are still on", async () => {
    prisma.session.findFirst
      .mockResolvedValueOnce({ ...sessionRow, emailOtp: true } as never)
      .mockResolvedValueOnce({ id: "sess_1" } as never);
    expect((await call(happyBody)).status).toBe(200);
  });
});
