import { z } from "zod";
import { type NextRequest, NextResponse } from "next/server";
import { env } from "@/env";
import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import type { StorageProvider } from "@/generated/prisma/client";
import {
  RedirectError,
  redirectWithError,
  redirectWithMessage,
} from "@/utils/oauth/redirect";
import { verifyEmailAccountAccess } from "@/utils/oauth/verify";
import { validateSignedOAuthState } from "@/utils/oauth/state";
import { prefixPath } from "@/utils/path";
import {
  exchangeStorageCode,
  fetchStorageAccount,
  STORAGE_PKCE_COOKIE_NAME,
  STORAGE_STATE_COOKIE_NAME,
} from "@/utils/storage/oauth";

const stateSchema = z.object({
  emailAccountId: z.string().min(1).max(64),
  type: z.literal("storage"),
  provider: z.enum(["dropbox", "box"]),
});

export async function handleStorageCallback(
  request: NextRequest,
  provider: StorageProvider,
  logger: Logger,
): Promise<NextResponse> {
  const fallbackUrl = new URL("/storage", env.NEXT_PUBLIC_BASE_URL);
  const response = NextResponse.redirect(fallbackUrl);
  response.cookies.delete(STORAGE_STATE_COOKIE_NAME);
  response.cookies.delete(STORAGE_PKCE_COOKIE_NAME);
  const headers = response.headers;

  try {
    const { searchParams } = request.nextUrl;
    const code = searchParams.get("code");
    if (!code || code.length < 10) {
      fallbackUrl.searchParams.set("error", "missing_code");
      throw new RedirectError(fallbackUrl, headers);
    }

    const validation = validateSignedOAuthState<Record<string, unknown>>({
      receivedState: searchParams.get("state"),
      storedState: request.cookies.get(STORAGE_STATE_COOKIE_NAME)?.value,
    });
    if (!validation.success) {
      logger.warn("Invalid state during storage callback", {
        error: validation.error,
      });
      fallbackUrl.searchParams.set("error", validation.error);
      throw new RedirectError(fallbackUrl, headers);
    }
    const state = stateSchema.safeParse(validation.state);
    if (!state.success || state.data.provider !== provider) {
      fallbackUrl.searchParams.set("error", "invalid_state_format");
      throw new RedirectError(fallbackUrl, headers);
    }

    const { emailAccountId } = state.data;
    const finalUrl = new URL(
      prefixPath(emailAccountId, "/storage"),
      env.NEXT_PUBLIC_BASE_URL,
    );
    await verifyEmailAccountAccess(emailAccountId, logger, finalUrl, headers);

    const tokens = await exchangeStorageCode({
      provider,
      code,
      codeVerifier: request.cookies.get(STORAGE_PKCE_COOKIE_NAME)?.value,
    });
    const account = await fetchStorageAccount({
      provider,
      accessToken: tokens.accessToken,
    });

    const data = {
      email: account.email,
      providerAccountId: account.accountId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      isConnected: true,
    };
    const connection = await upsertStorageConnection({
      provider,
      emailAccountId,
      data,
    });
    logger.info("Storage connected", {
      emailAccountId,
      provider,
      connectionId: connection.id,
    });
    return redirectWithMessage(finalUrl, "storage_connected", headers);
  } catch (error) {
    if (error instanceof RedirectError)
      return redirectWithError(
        error.redirectUrl,
        error.redirectUrl.searchParams.get("error") ?? "connection_failed",
        error.responseHeaders,
      );
    logger.error("Error in storage callback", { error });
    return redirectWithError(fallbackUrl, "connection_failed", headers);
  }
}

export async function upsertStorageConnection({
  provider,
  emailAccountId,
  data,
}: {
  provider: StorageProvider;
  emailAccountId: string;
  data: {
    email: string;
    providerAccountId: string | null;
    accessToken: string;
    refreshToken: string;
    expiresAt: Date | null;
    isConnected: boolean;
  };
}) {
  const where = { emailAccountId_provider: { emailAccountId, provider } };
  const existing = await prisma.storageConnection.findUnique({
    where,
    select: { id: true, email: true, providerAccountId: true },
  });
  const upsert = prisma.storageConnection.upsert({
    where,
    update: data,
    create: { ...data, provider, emailAccountId },
  });
  if (
    existing &&
    (existing.providerAccountId || existing.email.toLowerCase()) !==
      (data.providerAccountId || data.email.toLowerCase())
  ) {
    // One transaction: a stop between the delete and the create would leave
    // the mailbox with no link at all.
    const [, connection] = await prisma.$transaction([
      prisma.storageConnection.delete({ where: { id: existing.id } }),
      upsert,
    ]);
    return connection;
  }
  return await upsert;
}
