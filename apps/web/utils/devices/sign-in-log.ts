import type { SignInLogEvent, SignInLogMethod } from "@/generated/prisma/enums";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const logger = createScopedLogger("sign-in-log");

type SignInLogInput = {
  userId: string;
  event: SignInLogEvent;
  method?: SignInLogMethod | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  appName?: string | null;
  sessionHash?: string | null;
};

// A history row never gets in the way of signing in or out. The address is not
// written to the server log, so only the kind of failure is.
export async function recordSignInEvent(
  input: SignInLogInput | SignInLogInput[],
) {
  const rows = Array.isArray(input) ? input : [input];
  if (!rows.length) return;
  try {
    await prisma.signInLog.createMany({ data: rows.map(toRow) });
  } catch (error) {
    logger.warn("Could not write sign-in log", {
      errorName: error instanceof Error ? error.name : undefined,
      errorCode:
        typeof error === "object" && error && "code" in error
          ? String(error.code)
          : undefined,
    });
  }
}

export function getSignInMethod({
  provider,
  emailOtp,
  hasRequestContext,
}: {
  provider: "google" | "microsoft" | "apple" | "sso" | "unknown";
  emailOtp: boolean;
  hasRequestContext: boolean;
}): SignInLogMethod | null {
  if (emailOtp) return "EMAIL_CODE";
  switch (provider) {
    case "google":
      return "GOOGLE";
    case "microsoft":
      return "MICROSOFT";
    case "apple":
      return "APPLE";
    case "sso":
      return "COMPANY";
    default:
      // The phone app's session is made outside the library's own request.
      return hasRequestContext ? null : "PHONE_APP";
  }
}

function toRow(input: SignInLogInput) {
  return {
    userId: input.userId,
    event: input.event,
    method: input.method ?? null,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
    appName: input.appName ?? null,
    sessionHash: input.sessionHash ?? null,
  };
}
