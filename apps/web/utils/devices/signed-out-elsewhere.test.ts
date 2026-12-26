import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { hashSessionToken } from "@/utils/devices/session-hash";
import { getSignedOutRedirect } from "@/utils/devices/signed-out-elsewhere";

vi.mock("@/utils/prisma");

const cookieName = "__Secure-better-auth.session_token";
const cookie = [{ name: cookieName, value: "secret-1.signature-1" }];

describe("where a device without a session goes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("signed out elsewhere goes to /logout", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue({
      id: "log-1",
    } as never);

    expect(await getSignedOutRedirect(cookie)).toBe("/logout");
    expect(prisma.signInLog.findFirst).toHaveBeenCalledWith({
      where: {
        sessionHash: hashSessionToken("secret-1"),
        event: "SIGNED_OUT_ELSEWHERE",
      },
      select: { id: true },
    });
  });

  it("ran out goes to /login", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue(null);

    expect(await getSignedOutRedirect(cookie)).toBe("/login");
  });

  it("no cookie goes to /login without a lookup", async () => {
    expect(await getSignedOutRedirect([])).toBe("/login");
    expect(prisma.signInLog.findFirst).not.toHaveBeenCalled();
  });

  it("the marker from the first refused request keeps the answer after the session cookie is gone", async () => {
    expect(
      await getSignedOutRedirect([
        { name: "signed-out-elsewhere", value: "1" },
      ]),
    ).toBe("/logout");
    expect(prisma.signInLog.findFirst).not.toHaveBeenCalled();
  });

  it("a failed lookup goes to /login", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockRejectedValue(new Error("down"));

    expect(await getSignedOutRedirect(cookie)).toBe("/login");
  });

  it("reads the secret from a cookie value that is url-encoded", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue(null);

    await getSignedOutRedirect([
      { name: "better-auth.session_token", value: "secret%2D2.sig%2Fabc%3D" },
    ]);

    expect(prisma.signInLog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          sessionHash: hashSessionToken("secret-2"),
        }),
      }),
    );
  });
});
