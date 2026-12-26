import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { hashSessionToken } from "@/utils/devices/session-hash";
import { getMarkerChange } from "@/utils/devices/signed-out-marker-plugin";

vi.mock("@/utils/prisma");

const session = (secret: string) => ({
  name: "better-auth.session_token",
  value: `${secret}.signature`,
});
const marker = (secret: string) => ({
  name: "signed-out-elsewhere",
  value: hashSessionToken(secret),
});

describe("when the signed-out marker is set or removed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue(null);
  });

  it("a refused session that was signed out elsewhere gets a marker holding its own hash", async () => {
    vi.mocked(prisma.signInLog.findFirst).mockResolvedValue({
      id: "log-1",
    } as never);

    expect(
      await getMarkerChange({
        returned: null,
        newSession: null,
        cookies: [session("old")],
      }),
    ).toEqual({ set: hashSessionToken("old") });
  });

  it("a session that only ran out gets none", async () => {
    expect(
      await getMarkerChange({
        returned: null,
        newSession: null,
        cookies: [session("old")],
      }),
    ).toBeNull();
  });

  it("a valid session seen removes an old marker", async () => {
    expect(
      await getMarkerChange({
        returned: { session: {}, user: {} },
        newSession: null,
        cookies: [session("new"), marker("old")],
      }),
    ).toEqual({ clear: true });
  });

  it("every successful sign-in removes an old marker", async () => {
    expect(
      await getMarkerChange({
        returned: null,
        newSession: { session: {}, user: {} },
        cookies: [marker("old")],
      }),
    ).toEqual({ clear: true });
  });

  it("nothing to remove when there is no marker", async () => {
    expect(
      await getMarkerChange({
        returned: { session: {}, user: {} },
        newSession: null,
        cookies: [session("new")],
      }),
    ).toBeNull();
  });
});
