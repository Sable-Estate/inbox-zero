import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createRavenAssertion } from "@/utils/raven/sso-assertion";
import { POST } from "./route";

const { envMock } = vi.hoisted(() => ({
  envMock: { RAVEN_SSO_SECRET: undefined as string | undefined },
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
const call = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/raven/session-check", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
const token = (key = secret, now = new Date()) =>
  createRavenAssertion({ user, sid: "sess_1", secret: key, now });

describe("POST /api/raven/session-check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.RAVEN_SSO_SECRET = secret;
  });

  it("is off (404) while the secret is unset", async () => {
    envMock.RAVEN_SSO_SECRET = undefined;
    const res = await call({ assertion: token(secret) });
    expect(res.status).toBe(404);
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });

  it("answers active:true while the Elite session exists", async () => {
    prisma.session.findFirst.mockResolvedValue({ id: "sess_1" } as never);
    const res = await call({ assertion: token() });
    expect(await res.json()).toEqual({ active: true });
    expect(prisma.session.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "sess_1", userId: "user_1" }),
      }),
    );
  });

  it("answers active:false for a valid assertion after Elite sign-out", async () => {
    prisma.session.findFirst.mockResolvedValue(null);
    const res = await call({ assertion: token() });
    expect(await res.json()).toEqual({ active: false });
  });

  it("still checks an assertion older than its 5 minute life", async () => {
    prisma.session.findFirst.mockResolvedValue(null);
    const old = token(secret, new Date(Date.now() - 60 * 60 * 1000));
    const res = await call({ assertion: old });
    expect(res.status).toBe(200);
    expect(prisma.session.findFirst).toHaveBeenCalled();
  });

  it("refuses a bad HMAC before touching the database", async () => {
    const res = await call({ assertion: token(`${secret}x`) });
    expect(res.status).toBe(401);
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a missing assertion", async () => {
    const res = await call({});
    expect(res.status).toBe(400);
    expect(prisma.session.findFirst).not.toHaveBeenCalled();
  });

  it("accepts the hand-off assertion with identities too", async () => {
    prisma.session.findFirst.mockResolvedValue({ id: "sess_1" } as never);
    const handOff = createRavenAssertion({
      user,
      sid: "sess_1",
      secret,
      identities: [{ provider: "google", subject: "google-sub-1", tenant: "" }],
    });
    const res = await call({ assertion: handOff });
    expect(await res.json()).toEqual({ active: true });
  });
});
