import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { logSessionCreated } from "@/utils/devices/session-log-hooks";
import { logAppConnected } from "@/utils/devices/app-connected-plugin";

vi.mock("@/utils/prisma");

const browser =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
const phoneApp = "InboxApp/1.2 CFNetwork/1494 Darwin/23.4.0";
const macApp =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Inbox/1.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36";

const session = (userAgent: string, emailOtp = false) => ({
  userId: "user-1",
  expiresAt: new Date(Date.now() + 1000 * 60),
  ipAddress: "203.0.113.5",
  userAgent,
  emailOtp,
});

const insideLibrary = (id?: string, path = "/callback/:id") =>
  ({ path, params: id ? { id } : {} }) as never;

describe("every way in writes exactly one history row with its method", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["Google", insideLibrary("google"), browser, false, "GOOGLE"],
    ["Microsoft", insideLibrary("microsoft"), browser, false, "MICROSOFT"],
    ["Apple", insideLibrary("apple"), browser, false, "APPLE"],
    [
      "company sign-in",
      insideLibrary(undefined, "/sso/callback/acme"),
      browser,
      false,
      "COMPANY",
    ],
    [
      "email code",
      insideLibrary(undefined, "/sign-in/email-otp"),
      browser,
      true,
      "EMAIL_CODE",
    ],
    ["phone app", null, phoneApp, false, "PHONE_APP"],
    ["Mac app", null, macApp, false, "MAC_APP"],
  ] as const)("%s", async (_name, context, userAgent, emailOtp, method) => {
    await logSessionCreated(session(userAgent, emailOtp), context as never);

    expect(prisma.signInLog.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.signInLog.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          userId: "user-1",
          event: "SIGNED_IN",
          method,
          ipAddress: "203.0.113.5",
        }),
      ],
    });
  });

  it("connector", async () => {
    vi.mocked(prisma.oauthClient.findFirst).mockResolvedValue({
      name: "Notes helper",
    } as never);

    await logAppConnected({
      userId: "user-1",
      body: { accept: true, oauth_query: "client_id=app-1" },
      failed: false,
      headers: new Headers({ "user-agent": browser }),
    });

    expect(prisma.signInLog.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.signInLog.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          event: "APP_CONNECTED",
          method: "CONNECTOR",
          appName: "Notes helper",
        }),
      ],
    });
  });
});
