import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { consumeRavenCode, createRavenCode } from "./sso-code";

const { envMock } = vi.hoisted(() => ({
  envMock: {
    AUTH_SECRET: "test-auth-secret",
    NEXTAUTH_SECRET: undefined as string | undefined,
  },
}));

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({ env: envMock }));

const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const input = {
  userId: "user_1",
  sessionId: "sess_1",
  codeChallenge: challenge,
};
const hashCode = (code: string) =>
  createHmac("sha256", envMock.AUTH_SECRET)
    .update(`raven-code:${code}`)
    .digest("base64url");

describe("raven one-time code", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.verificationToken.deleteMany.mockResolvedValue({
      count: 0,
    } as never);
    prisma.verificationToken.create.mockResolvedValue({} as never);
  });

  it("stores only the HMAC of the code, with the challenge, for 60 seconds", async () => {
    const before = Date.now();
    const code = await createRavenCode(input);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    const created = prisma.verificationToken.create.mock.calls[0][0].data;
    expect(created.token).toBe(hashCode(code));
    expect(created.token).not.toContain(code);
    expect(created.identifier).toBe(
      `raven-code:${JSON.stringify({
        userId: "user_1",
        sessionId: "sess_1",
        codeChallenge: challenge,
      })}`,
    );
    expect(created.identifier).not.toContain(code);
    const ttl = created.expires.getTime() - before;
    expect(ttl).toBeGreaterThanOrEqual(59_000);
    expect(ttl).toBeLessThanOrEqual(61_000);
  });

  it("sweeps only expired raven-code rows when making a code", async () => {
    await createRavenCode(input);
    expect(prisma.verificationToken.deleteMany).toHaveBeenCalledWith({
      where: {
        identifier: { startsWith: "raven-code:" },
        expires: { lte: expect.any(Date) },
      },
    });
  });

  it("takes a code with one conditional delete", async () => {
    const code = "c".repeat(43);
    const identifier = `raven-code:${JSON.stringify(input)}`;
    prisma.verificationToken.findUnique.mockResolvedValue({
      token: hashCode(code),
      identifier,
      expires: new Date(Date.now() + 30_000),
    } as never);
    prisma.verificationToken.deleteMany.mockResolvedValue({
      count: 1,
    } as never);

    expect(await consumeRavenCode({ code, codeVerifier: verifier })).toEqual({
      userId: "user_1",
      sessionId: "sess_1",
    });
    expect(prisma.verificationToken.deleteMany).toHaveBeenCalledWith({
      where: {
        token: hashCode(code),
        identifier,
        expires: { gt: expect.any(Date) },
      },
    });
  });

  it("gives nothing on a second use", async () => {
    const code = "c".repeat(43);
    prisma.verificationToken.findUnique.mockResolvedValue({
      token: hashCode(code),
      identifier: `raven-code:${JSON.stringify(input)}`,
      expires: new Date(Date.now() + 30_000),
    } as never);
    prisma.verificationToken.deleteMany.mockResolvedValue({
      count: 0,
    } as never);
    expect(await consumeRavenCode({ code, codeVerifier: verifier })).toBeNull();
  });

  it("gives nothing for an expired code, without deleting", async () => {
    const code = "c".repeat(43);
    prisma.verificationToken.findUnique.mockResolvedValue({
      token: hashCode(code),
      identifier: `raven-code:${JSON.stringify(input)}`,
      expires: new Date(Date.now() - 1000),
    } as never);
    expect(await consumeRavenCode({ code, codeVerifier: verifier })).toBeNull();
    expect(prisma.verificationToken.deleteMany).not.toHaveBeenCalled();
  });

  it("gives nothing for a wrong verifier, without deleting", async () => {
    const code = "c".repeat(43);
    prisma.verificationToken.findUnique.mockResolvedValue({
      token: hashCode(code),
      identifier: `raven-code:${JSON.stringify(input)}`,
      expires: new Date(Date.now() + 30_000),
    } as never);
    expect(
      await consumeRavenCode({ code, codeVerifier: "w".repeat(43) }),
    ).toBeNull();
    expect(prisma.verificationToken.deleteMany).not.toHaveBeenCalled();
  });

  it("gives nothing for a malformed code or verifier, before any read", async () => {
    expect(
      await consumeRavenCode({ code: "short", codeVerifier: verifier }),
    ).toBeNull();
    expect(
      await consumeRavenCode({ code: "c".repeat(43), codeVerifier: "short" }),
    ).toBeNull();
    expect(prisma.verificationToken.findUnique).not.toHaveBeenCalled();
  });

  it("gives nothing for an unknown code", async () => {
    prisma.verificationToken.findUnique.mockResolvedValue(null);
    expect(
      await consumeRavenCode({ code: "c".repeat(43), codeVerifier: verifier }),
    ).toBeNull();
  });
});
