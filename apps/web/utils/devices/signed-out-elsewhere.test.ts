import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { hashSessionToken } from "@/utils/devices/session-hash";
import {
  getSignedOutRedirect,
  wasSignedOutElsewhere,
  wasSignedOutElsewhereQuickly,
} from "@/utils/devices/signed-out-elsewhere";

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
        { name: "signed-out-elsewhere", value: hashSessionToken("secret-1") },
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

describe("the marker counts only for the session it was set for", () => {
  const marker = (secret: string) => ({
    name: "signed-out-elsewhere",
    value: hashSessionToken(secret),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue(null);
  });

  it("is believed when the present cookie is that session", async () => {
    expect(await wasSignedOutElsewhere([cookie[0], marker("secret-1")])).toBe(
      true,
    );
  });

  it("is believed when there is no session cookie", async () => {
    expect(await wasSignedOutElsewhere([marker("secret-1")])).toBe(true);
  });

  it("is not believed once a different session is present", async () => {
    const newSignIn = [
      { name: cookieName, value: "secret-2.signature-2" },
      marker("secret-1"),
    ];

    expect(await wasSignedOutElsewhere(newSignIn)).toBe(false);
    expect(await getSignedOutRedirect(newSignIn)).toBe("/login");
  });

  it("a marker that is not a session hash is not believed", async () => {
    expect(
      await wasSignedOutElsewhere([
        { name: cookieName, value: "secret-2.signature-2" },
        { name: "signed-out-elsewhere", value: "1" },
      ]),
    ).toBe(false);
  });

  it("a different session that was itself signed out elsewhere still counts", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue({
      id: "log-2",
    } as never);

    expect(
      await wasSignedOutElsewhere([
        { name: cookieName, value: "secret-2.signature-2" },
        marker("secret-1"),
      ]),
    ).toBe(true);
  });
});

describe("the login page does not wait for a slow database", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("shows the form when the answer takes over 2 seconds", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockReturnValue(
      new Promise(() => {}) as never,
    );

    const answer = wasSignedOutElsewhereQuickly(cookie);
    await vi.advanceTimersByTimeAsync(2001);

    expect(await answer).toBe(false);
  });

  it("shows the form when the database is down", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockRejectedValue(new Error("down"));

    expect(await wasSignedOutElsewhereQuickly(cookie)).toBe(false);
  });

  it("still sends a device that was signed out elsewhere to /logout", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue({
      id: "log-1",
    } as never);

    expect(await wasSignedOutElsewhereQuickly(cookie)).toBe(true);
  });
});
