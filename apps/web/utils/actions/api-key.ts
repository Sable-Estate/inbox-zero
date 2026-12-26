"use server";

import {
  createApiKeyBody,
  reduceMcpConnectionScopesBody,
  deactivateApiKeyBody,
  revokeMcpConnectionBody,
  updateMcpServerAccessBody,
} from "@/utils/actions/api-key.validation";
import {
  reduceMcpConnectionScopes,
  revokeMcpConnection,
} from "@/utils/mcp/connections";
import { headers } from "next/headers";
import prisma from "@/utils/prisma";
import { getRequestDevice } from "@/utils/devices/request-device";
import { recordSignInEvent } from "@/utils/devices/sign-in-log";
import { generateSecureToken, hashApiKey } from "@/utils/api-key";
import { actionClient, actionClientUser } from "@/utils/actions/safe-action";
import { SafeError } from "@/utils/error";
import { env } from "@/env";
import { isMcpServerAvailable } from "@/utils/mcp/config";
import type { ApiKeyExpiryValue } from "@/utils/api-key-scopes";

const apiKeyActionClient = actionClient.use(async ({ ctx, next }) => {
  if (ctx.session.session.emailOtp) {
    throw new SafeError(
      "Sign in with your connected provider to manage API keys.",
    );
  }
  return next();
});

export const createApiKeyAction = apiKeyActionClient
  .metadata({ name: "createApiKey" })
  .inputSchema(createApiKeyBody)
  .action(
    async ({
      ctx: { userId, emailAccountId },
      parsedInput: { name, scopes, expiresIn },
    }) => {
      if (!env.NEXT_PUBLIC_EXTERNAL_API_ENABLED) {
        throw new SafeError("External API is not enabled");
      }
      const secretKey = generateSecureToken();
      const hashedKey = hashApiKey(secretKey);

      await prisma.apiKey.create({
        data: {
          userId,
          emailAccountId,
          name: name || "Management key",
          hashedKey,
          isActive: true,
          scopes,
          expiresAt: getApiKeyExpiryDate(expiresIn),
        },
      });

      return { secretKey };
    },
  );

export const deactivateApiKeyAction = apiKeyActionClient
  .metadata({ name: "deactivateApiKey" })
  .inputSchema(deactivateApiKeyBody)
  .action(async ({ ctx: { userId, emailAccountId }, parsedInput: { id } }) => {
    await prisma.apiKey.update({
      where: { id, userId, emailAccountId },
      data: { isActive: false },
    });
  });

export const reactivateApiKeyAction = apiKeyActionClient
  .metadata({ name: "reactivateApiKey" })
  .inputSchema(deactivateApiKeyBody)
  .action(async ({ ctx: { userId, emailAccountId }, parsedInput: { id } }) => {
    // Undo of a click on "Disconnect": the same key works again.
    const { count } = await prisma.apiKey.updateMany({
      where: {
        id,
        userId,
        emailAccountId,
        isActive: false,
        updatedAt: { gt: new Date(Date.now() - UNDO_WINDOW_MS) },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      data: { isActive: true },
    });
    if (count > 0) return;

    const ranOut = await prisma.apiKey.findFirst({
      where: { id, userId, emailAccountId, expiresAt: { lte: new Date() } },
      select: { id: true },
    });
    if (ranOut) {
      throw new SafeError(
        "This access key has run out, so it can't be turned back on.",
      );
    }
    const tooLate = await prisma.apiKey.findFirst({
      where: { id, userId, emailAccountId, isActive: false },
      select: { id: true },
    });
    if (tooLate) {
      throw new SafeError(
        "This access key was turned off more than an hour ago, so it can't be turned back on.",
      );
    }
    // A second press or another tab already turned it back on: that is done.
    const alreadyOn = await prisma.apiKey.findFirst({
      where: { id, userId, emailAccountId, isActive: true },
      select: { id: true },
    });
    if (!alreadyOn) throw new SafeError("Access key not found");
  });

export const updateMcpServerAccessAction = actionClientUser
  .metadata({ name: "updateMcpServerAccess" })
  .inputSchema(updateMcpServerAccessBody)
  .action(async ({ ctx: { userId, session }, parsedInput: { enabled } }) => {
    if (session.session.emailOtp) {
      throw new SafeError(
        "Sign in with your connected provider to manage MCP access.",
      );
    }
    if (enabled && !isMcpServerAvailable()) {
      throw new SafeError("MCP server is not enabled");
    }

    const requestHeaders = await headers();
    const disconnected = enabled
      ? []
      : await prisma.oauthConsent.findMany({
          where: { userId },
          select: { client: { select: { name: true } } },
        });

    await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          mcpServerEnabled: enabled,
          ...(!enabled && { mcpTokenVersion: { increment: 1 } }),
        },
      }),
      ...(!enabled
        ? [
            prisma.oauthAccessToken.deleteMany({ where: { userId } }),
            prisma.oauthRefreshToken.deleteMany({ where: { userId } }),
            prisma.oauthConsent.deleteMany({ where: { userId } }),
          ]
        : []),
    ]);

    await recordSignInEvent(
      disconnected.map((consent) => ({
        userId,
        event: "APP_DISCONNECTED" as const,
        appName: consent.client.name || "AI app",
        ...getRequestDevice(requestHeaders),
      })),
    );

    return { enabled };
  });

export const revokeMcpConnectionAction = actionClientUser
  .metadata({ name: "revokeMcpConnection" })
  .inputSchema(revokeMcpConnectionBody)
  .action(async ({ ctx: { userId, session }, parsedInput: { clientId } }) => {
    if (session.session.emailOtp) {
      throw new SafeError(
        "Sign in with your connected provider to manage MCP access.",
      );
    }

    const { appName } = await revokeMcpConnection({ userId, clientId });
    await recordSignInEvent({
      userId,
      event: "APP_DISCONNECTED",
      appName,
      ...getRequestDevice(await headers()),
    });
    return { clientId };
  });

export const reduceMcpConnectionScopesAction = actionClientUser
  .metadata({ name: "reduceMcpConnectionScopes" })
  .inputSchema(reduceMcpConnectionScopesBody)
  .action(async ({ ctx: { userId, session }, parsedInput }) => {
    if (session.session.emailOtp) {
      throw new SafeError(
        "Sign in with your connected provider to manage MCP access.",
      );
    }
    return reduceMcpConnectionScopes({ userId, ...parsedInput });
  });

const UNDO_WINDOW_MS = 60 * 60 * 1000;

function getApiKeyExpiryDate(expiresIn: ApiKeyExpiryValue): Date | null {
  if (expiresIn === "never") return null;

  const days = Number.parseInt(expiresIn, 10);
  if (Number.isNaN(days)) return null;

  const expiryDate = new Date();
  expiryDate.setDate(expiryDate.getDate() + days);
  return expiryDate;
}
