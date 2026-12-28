import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { verifyRavenAssertion } from "@/utils/raven/sso-assertion";
import { GET } from "./route";

const { envMock, getSession } = vi.hoisted(() => ({
  envMock: { RAVEN_SSO_SECRET: undefined as string | undefined },
  getSession: vi.fn(),
}));

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({ env: envMock }));
vi.mock("@/utils/auth", () => ({
  betterAuthConfig: { api: { getSession } },
}));
vi.mock("@/utils/middleware", () => ({
  withAuth:
    (_scope: string, handler: (req: unknown) => Promise<Response>) =>
    (req: NextRequest) =>
      handler(Object.assign(req, { auth: { userId: "user_1" } })),
}));

const secret = "test-secret-test-secret-test-secret-1234";
const call = () =>
  GET(new NextRequest("http://localhost/api/raven/assertion"), {
    params: Promise.resolve({}),
  });

describe("GET /api/raven/assertion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.RAVEN_SSO_SECRET = secret;
    getSession.mockResolvedValue({ session: { id: "sess_1" } });
    prisma.user.findUnique.mockResolvedValue({
      id: "user_1",
      email: "ada@example.test",
      name: "Ada",
      emailVerified: true,
    } as never);
  });

  it("is off (404) while the secret is unset", async () => {
    envMock.RAVEN_SSO_SECRET = undefined;
    const res = await call();
    expect(res.status).toBe(404);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it("issues an assertion bound to the better-auth session id", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(
      verifyRavenAssertion({ token: body.assertion, secret }),
    ).toMatchObject({
      personId: "user_1",
      sid: "sess_1",
    });
  });

  it("refuses an unverified email with 403 and no token", async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: "user_1",
      email: "ada@example.test",
      name: "Ada",
      emailVerified: false,
    } as never);
    const res = await call();
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toEqual({
      error: "Verify your email address before signing in to Raven",
    });
  });

  it("refuses when there is no better-auth session", async () => {
    getSession.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
  });

  it("keeps exactly today's response keys and claim keys", async () => {
    const res = await call();
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["assertion", "person"]);
    expect(Object.keys(body.person)).toEqual(["personId", "email", "name"]);
    const claims = JSON.parse(
      Buffer.from(body.assertion.split(".")[0], "base64url").toString(),
    );
    expect(Object.keys(claims)).toEqual([
      "iss",
      "aud",
      "iat",
      "exp",
      "sid",
      "personId",
      "email",
      "name",
    ]);
  });
});
