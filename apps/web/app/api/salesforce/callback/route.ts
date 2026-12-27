import { NextResponse } from "next/server";
import { env } from "@/env";
import {
  SALESFORCE_PKCE_COOKIE,
  SALESFORCE_STATE_COOKIE,
  exchangeCodeAndLink,
} from "@/utils/crm/salesforce/link";
import { withError } from "@/utils/middleware";
import { validateSignedOAuthState } from "@/utils/oauth/state";
import { prefixPath } from "@/utils/path";
import prisma from "@/utils/prisma";

const STATE_COOKIE = SALESFORCE_STATE_COOKIE;
const PKCE_COOKIE = SALESFORCE_PKCE_COOKIE;
const ROW_NAME = "salesforce-direct";

export const GET = withError("salesforce/callback", async (request) => {
  const logger = request.logger;
  const params = request.nextUrl.searchParams;
  const storedState = request.cookies.get(STATE_COOKIE)?.value;
  const verifier = request.cookies.get(PKCE_COOKIE)?.value;

  const finish = (target: URL) => {
    const response = NextResponse.redirect(target);
    response.cookies.delete(STATE_COOKIE);
    response.cookies.delete(PKCE_COOKIE);
    return response;
  };
  let target = new URL("/integrations", env.NEXT_PUBLIC_BASE_URL);

  const validation = validateSignedOAuthState<{
    userId: string;
    emailAccountId: string;
    isSandbox: boolean;
    type: string;
  }>({ receivedState: params.get("state"), storedState });
  if (!validation.success || validation.state.type !== "salesforce") {
    target.searchParams.set("error", "invalid_state");
    return finish(target);
  }
  const { userId, emailAccountId, isSandbox } = validation.state;
  target = new URL(
    prefixPath(emailAccountId, "/integrations"),
    env.NEXT_PUBLIC_BASE_URL,
  );

  const owned = await prisma.emailAccount.findFirst({
    where: { id: emailAccountId, userId },
    select: { id: true },
  });
  if (!owned) {
    target.searchParams.set("error", "forbidden");
    return finish(target);
  }

  const code = params.get("code");
  if (params.get("error") || !code || !verifier) {
    target.searchParams.set(
      "error",
      params.get("error") === "access_denied" ? "cancelled" : "oauth_error",
    );
    return finish(target);
  }

  try {
    await exchangeCodeAndLink({
      userId,
      code,
      verifier,
      isSandbox: Boolean(isSandbox),
      redirectUri: `${env.NEXT_PUBLIC_BASE_URL}/api/salesforce/callback`,
    });
    target.searchParams.set("connected", ROW_NAME);
  } catch {
    logger.warn("Salesforce sign-in did not finish");
    target.searchParams.set("error", "connection_failed");
  }
  return finish(target);
});
