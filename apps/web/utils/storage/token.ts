import prisma from "@/utils/prisma";
import type { Logger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import type { StorageConnection } from "@/generated/prisma/client";
import { refreshStorageToken, TokenRequestError } from "@/utils/storage/oauth";

const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

/** A usable access token, refreshed when it is near expiry. */
export async function getStorageAccessToken({
  connection,
  logger,
  fetchFn,
}: {
  connection: Pick<
    StorageConnection,
    "id" | "provider" | "accessToken" | "refreshToken" | "expiresAt"
  >;
  logger: Logger;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const reconnect = () =>
    new SafeError(
      "Unable to access your storage. Please reconnect it and try again.",
    );
  if (!connection.refreshToken) throw reconnect();
  if (
    connection.accessToken &&
    connection.expiresAt &&
    connection.expiresAt.getTime() > Date.now() + EXPIRY_BUFFER_MS
  )
    return connection.accessToken;

  try {
    const tokens = await refreshStorageToken({
      provider: connection.provider,
      refreshToken: connection.refreshToken,
      fetchFn,
    });
    await prisma.storageConnection.update({
      where: { id: connection.id },
      data: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || connection.refreshToken,
        expiresAt: tokens.expiresAt,
      },
    });
    return tokens.accessToken;
  } catch (error) {
    // 400/401 means the refresh token is dead; anything else may pass on retry.
    if (
      error instanceof TokenRequestError &&
      (error.status === 400 || error.status === 401)
    ) {
      logger.warn("Storage refresh token rejected; disconnecting", {
        connectionId: connection.id,
      });
      await prisma.storageConnection.update({
        where: { id: connection.id },
        data: { isConnected: false },
      });
      throw reconnect();
    }
    throw error;
  }
}
