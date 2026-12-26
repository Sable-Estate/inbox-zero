import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { withAuth } from "@/utils/middleware";
import { getAccountLinkingAuthorizationUrl } from "@/utils/oauth/linking-auth-url";
import {
  OUTLOOK_CONSENT_ERROR_COOKIE_NAME,
  OUTLOOK_LINKING_STATE_COOKIE_NAME,
} from "@/utils/outlook/constants";
import {
  REQUIRED_SCOPES as OUTLOOK_REQUIRED_SCOPES,
  SCOPES as OUTLOOK_SCOPES,
} from "@/utils/outlook/scopes";
import prisma from "@/utils/prisma";
import { hasActiveAccountLinkingUser } from "@/utils/oauth/account-linking";
import { findReconnectTarget } from "@/utils/oauth/reconnect-target";
import { createOAuthLinkingAuditLogger } from "@/utils/oauth/linking-audit";
import {
  generateSignedOAuthState,
  oauthStateCookieOptions,
} from "@/utils/oauth/state";

export type GetOutlookAuthLinkUrlResponse = { url: string };

const getAuthUrl = ({
  userId,
  reconnectTarget,
  requiredOnly,
}: {
  userId: string;
  reconnectTarget: { id: string; email: string } | null;
  requiredOnly: boolean;
}) => {
  const stateNonce = randomUUID();
  const state = generateSignedOAuthState({
    type: "account-linking",
    provider: "microsoft",
    userId,
    nonce: stateNonce,
    ...(reconnectTarget && { reconnectEmailAccountId: reconnectTarget.id }),
  });

  const url = getAccountLinkingAuthorizationUrl({
    provider: "microsoft",
    state,
    loginHint: reconnectTarget?.email,
    requiredOnly,
  });

  return { url, state, stateNonce };
};

export const GET = withAuth("outlook/linking/auth-url", async (request) => {
  const userId = request.auth.userId;

  const hasActiveUser = await hasActiveAccountLinkingUser({
    targetUserId: userId,
    logger: request.logger,
  });

  if (!hasActiveUser) {
    return NextResponse.json(
      { error: "Unauthorized", isKnownError: true, redirectTo: "/logout" },
      { status: 401 },
    );
  }

  const reconnectEmailAccountId =
    request.nextUrl.searchParams.get("emailAccountId");
  const reconnectTarget = reconnectEmailAccountId
    ? await findReconnectTarget({
        emailAccountId: reconnectEmailAccountId,
        userId,
        provider: "microsoft",
      })
    : null;

  // Falling back to an unconstrained link would reconnect whichever mailbox the
  // browser is signed into, which is the outcome the target exists to prevent.
  if (reconnectEmailAccountId && !reconnectTarget) {
    return NextResponse.json(
      { error: "Account not found", isKnownError: true },
      { status: 404 },
    );
  }

  // After a consent error an extra permission must never keep a mailbox out.
  // Except when a reconnect already holds the contacts permission: asking for
  // less would take it away.
  const requiredOnly =
    request.cookies.has(OUTLOOK_CONSENT_ERROR_COOKIE_NAME) &&
    !(await holdsContactsPermission(reconnectTarget?.id));
  const {
    url: authUrl,
    state,
    stateNonce,
  } = getAuthUrl({ userId, reconnectTarget, requiredOnly });
  const parsedAuthUrl = new URL(authUrl);
  const logger = createOAuthLinkingAuditLogger({
    actorUserId: userId,
    logger: request.logger,
    provider: "microsoft",
    stateNonce,
    targetUserId: userId,
  });

  logger.info("OAuth linking flow initiated");

  logger.info("Generated Microsoft email linking auth URL", {
    prompt: parsedAuthUrl.searchParams.get("prompt"),
    redirectUri: parsedAuthUrl.searchParams.get("redirect_uri"),
    requestedScopes: requiredOnly ? OUTLOOK_REQUIRED_SCOPES : OUTLOOK_SCOPES,
  });

  const response = NextResponse.json({ url: authUrl });

  if (requiredOnly) response.cookies.delete(OUTLOOK_CONSENT_ERROR_COOKIE_NAME);
  response.cookies.set(
    OUTLOOK_LINKING_STATE_COOKIE_NAME,
    state,
    oauthStateCookieOptions,
  );

  return response;
});

async function holdsContactsPermission(emailAccountId: string | undefined) {
  if (!emailAccountId) return false;
  const found = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { account: { select: { scope: true } } },
  });
  return (found?.account.scope ?? "")
    .toLowerCase()
    .split(/[,\s]+/)
    .includes("contacts.read");
}
