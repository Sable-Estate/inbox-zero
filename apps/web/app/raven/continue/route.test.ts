import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { GET } from "./route";

const { envMock, authMock, headersMock } = vi.hoisted(() => ({
  envMock: {
    RAVEN_SSO_SECRET: undefined as string | undefined,
    RAVEN_URL: undefined as string | undefined,
    NEXT_PUBLIC_BASE_URL: "https://elite.example.test",
    AUTH_SECRET: "test-auth-secret",
    NEXTAUTH_SECRET: undefined as string | undefined,
  },
  authMock: vi.fn(),
  headersMock: vi.fn(),
}));

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({ env: envMock }));
vi.mock("@/utils/auth", () => ({ auth: authMock }));
vi.mock("next/headers", () => ({ headers: headersMock }));
vi.mock("@/utils/middleware", () => ({
  withError:
    (_scope: string, handler: (req: unknown) => Promise<Response>) =>
    (req: NextRequest) =>
      handler(req),
}));

const secret = "test-secret-test-secret-test-secret-1234";
const ravenUrl = "https://raven.example.test";
const state = "s".repeat(43);
const challenge = "c".repeat(43);
const query = `state=${state}&code_challenge=${challenge}`;
const path = `/raven/continue?${query}`;

const session = {
  user: {
    id: "user_1",
    email: "ada@example.test",
    emailVerified: true,
    scimAccessDisabled: false,
  },
  session: { id: "sess_1" },
};

const call = (url = `https://elite.example.test${path}`) =>
  GET(new NextRequest(url), { params: Promise.resolve({}) });

const location = (res: Response) => new URL(res.headers.get("location") ?? "");

describe("GET /raven/continue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.RAVEN_SSO_SECRET = secret;
    envMock.RAVEN_URL = ravenUrl;
    headersMock.mockResolvedValue(new Headers());
    authMock.mockResolvedValue(session);
    prisma.verificationToken.deleteMany.mockResolvedValue({
      count: 0,
    } as never);
    prisma.verificationToken.create.mockResolvedValue({} as never);
  });

  it("is off (404) while either setting is unset", async () => {
    envMock.RAVEN_SSO_SECRET = undefined;
    expect((await call()).status).toBe(404);
    envMock.RAVEN_SSO_SECRET = secret;
    envMock.RAVEN_URL = undefined;
    expect((await call()).status).toBe(404);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("answers a plain 400 for a missing, repeated or malformed state or challenge, signed in or not", async () => {
    const bad = [
      `/raven/continue?code_challenge=${challenge}`,
      `/raven/continue?state=${state}`,
      `/raven/continue?${query}&state=${state}`,
      `/raven/continue?${query}&code_challenge=${challenge}`,
      `/raven/continue?state=${"s".repeat(42)}&code_challenge=${challenge}`,
      `/raven/continue?state=${state}&code_challenge=${"c".repeat(42)}`,
      `/raven/continue?state=${"s".repeat(42)}!&code_challenge=${challenge}`,
      `/raven/continue?state=${state}&code_challenge=bad*${"c".repeat(39)}`,
    ];
    for (const url of bad) {
      const res = await call(`https://elite.example.test${url}`);
      expect(res.status, url).toBe(400);
    }
    authMock.mockResolvedValue(null);
    for (const url of bad) {
      const res = await call(`https://elite.example.test${url}`);
      expect(res.status, url).toBe(400);
    }
    expect(authMock).not.toHaveBeenCalled();
    expect(prisma.verificationToken.create).not.toHaveBeenCalled();
  });

  it("sends a signed-out person to Elite's own login with the whole query, never the request host", async () => {
    authMock.mockResolvedValue(null);
    const res = await call(`https://other-host.example.test${path}`);
    expect(res.status).toBe(302);
    const target = location(res);
    expect(target.origin).toBe("https://elite.example.test");
    expect(target.pathname).toBe("/login");
    expect(target.searchParams.get("next")).toBe(path);
    expect(authMock).toHaveBeenCalledWith(expect.any(Headers), {
      writeCookies: false,
    });
  });

  it("hands a signed-in person straight to Raven with a one-time code, no-store", async () => {
    const res = await call();
    expect(res.status).toBe(303);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const target = location(res);
    expect(target.origin).toBe(ravenUrl);
    expect(target.pathname).toBe("/signin/elite/callback");
    expect(target.searchParams.get("state")).toBe(state);
    const code = target.searchParams.get("code") ?? "";
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    const created = prisma.verificationToken.create.mock.calls[0][0].data;
    expect(created.token).toBe(
      createHmac("sha256", envMock.AUTH_SECRET)
        .update(`raven-code:${code}`)
        .digest("base64url"),
    );
    expect(JSON.parse(created.identifier.slice("raven-code:".length))).toEqual({
      userId: "user_1",
      sessionId: "sess_1",
      codeChallenge: challenge,
    });
    expect(created.identifier).not.toContain(code);
  });

  it("answers error=unavailable when the person is switched off or unverified", async () => {
    for (const user of [
      { ...session.user, scimAccessDisabled: true },
      { ...session.user, emailVerified: false },
    ]) {
      authMock.mockResolvedValue({ ...session, user });
      const res = await call();
      expect(res.status).toBe(303);
      const target = location(res);
      expect(target.searchParams.get("error")).toBe("unavailable");
      expect(target.searchParams.get("state")).toBe(state);
      expect(target.searchParams.has("code")).toBe(false);
    }
    expect(prisma.verificationToken.create).not.toHaveBeenCalled();
  });

  it("answers error=unavailable when the code cannot be stored", async () => {
    prisma.verificationToken.create.mockRejectedValue(new Error("db down"));
    const res = await call();
    expect(res.status).toBe(303);
    const target = location(res);
    expect(target.searchParams.get("error")).toBe("unavailable");
    expect(target.searchParams.get("state")).toBe(state);
    expect(target.searchParams.has("code")).toBe(false);
  });

  it("still gives a code when only driveLinkEndedAt is set", async () => {
    authMock.mockResolvedValue({
      ...session,
      user: { ...session.user, driveLinkEndedAt: new Date() },
    });
    const res = await call();
    expect(res.status).toBe(303);
    expect(location(res).searchParams.get("code")).toMatch(
      /^[A-Za-z0-9_-]{43}$/u,
    );
  });

  describe("log lines", () => {
    const spies: ReturnType<typeof vi.spyOn>[] = [];
    const lines: string[] = [];

    beforeEach(() => {
      lines.length = 0;
      for (const level of ["log", "info", "warn", "error"] as const) {
        spies.push(
          vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
            lines.push(args.map(String).join(" "));
          }),
        );
      }
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it("never writes the state or the code to a log line", async () => {
      const res = await call();
      const code = location(res).searchParams.get("code") ?? "";
      await call("https://elite.example.test/raven/continue?state=bad");
      authMock.mockResolvedValue({
        ...session,
        user: { ...session.user, emailVerified: false },
      });
      await call();
      expect(code).toBeTruthy();
      for (const line of lines) {
        expect(line).not.toContain(state);
        expect(line).not.toContain(code);
      }
    });
  });
});
