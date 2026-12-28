import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { hashSessionToken } from "@/utils/devices/session-hash";
import { createRavenAssertion } from "@/utils/raven/sso-assertion";
import { POST } from "./route";

const { envMock } = vi.hoisted(() => ({
  envMock: {
    RAVEN_SSO_SECRET: undefined as string | undefined,
    RAVEN_URL: undefined as string | undefined,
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
const user = { id: "user_1", email: "ada@example.test", name: "Ada" };
const sessionRow = {
  id: "sess_1",
  sessionToken: "session-token-1",
  ipAddress: "198.51.100.1",
  userAgent: "test-agent",
};

const assertion = (now = new Date(), identities?: []) =>
  createRavenAssertion({ user, sid: "sess_1", secret, now, identities });

function signedRequest(raw: string, key = secret) {
  return new NextRequest("http://localhost/api/raven/sign-out", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(raw)),
      "x-raven-signature": createHmac("sha256", key)
        .update(raw)
        .digest("base64url"),
    },
  });
}

const call = (body: unknown, key = secret) =>
  POST(signedRequest(JSON.stringify(body), key), {
    params: Promise.resolve({}),
  });

describe("POST /api/raven/sign-out", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.RAVEN_SSO_SECRET = secret;
    envMock.RAVEN_URL = "https://raven.example.test";
    prisma.session.findFirst.mockResolvedValue(sessionRow as never);
    prisma.$transaction.mockResolvedValue([] as never);
  });

  it("is off (404) while either setting is unset", async () => {
    envMock.RAVEN_SSO_SECRET = undefined;
    expect((await call({ assertion: assertion() })).status).toBe(404);
    envMock.RAVEN_SSO_SECRET = secret;
    envMock.RAVEN_URL = undefined;
    expect((await call({ assertion: assertion() })).status).toBe(404);
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });

  it("ends only that session and writes one log row", async () => {
    const res = await call({ assertion: assertion() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedOut: true });
    expect(prisma.session.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "sess_1", userId: "user_1" }),
      }),
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.signInLog.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: "user_1",
          event: "SIGNED_OUT_ELSEWHERE",
          ipAddress: sessionRow.ipAddress,
          userAgent: sessionRow.userAgent,
          sessionHash: hashSessionToken(sessionRow.sessionToken),
        },
      ],
    });
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user_1", id: { in: ["sess_1"] } },
    });
  });

  it("accepts both kinds of assertion", async () => {
    expect((await call({ assertion: assertion() })).status).toBe(200);
    expect((await call({ assertion: assertion(new Date(), []) })).status).toBe(
      200,
    );
  });

  it("ends the session even for an expired assertion", async () => {
    const old = assertion(new Date(Date.now() - 60 * 60 * 1000));
    const res = await call({ assertion: old });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedOut: true });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("answers signedOut:true with no log row when the session already ended or ran out", async () => {
    prisma.session.findFirst.mockResolvedValue(null);
    const res = await call({ assertion: assertion() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedOut: true });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.signInLog.createMany).not.toHaveBeenCalled();
    expect(prisma.session.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses a wrong signature before any database read", async () => {
    const res = await call({ assertion: assertion() }, `${secret}x`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid" });
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a wrong assertion", async () => {
    const forged = createRavenAssertion({
      user,
      sid: "sess_1",
      secret: `${secret}x`,
    });
    expect((await call({ assertion: forged })).status).toBe(400);
    expect((await call({ assertion: "not-an-assertion" })).status).toBe(400);
    expect((await call({})).status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a body over 16 KB before any database read", async () => {
    const raw = JSON.stringify({ assertion: assertion() });
    const res = await POST(
      new NextRequest("http://localhost/api/raven/sign-out", {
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
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });
});
