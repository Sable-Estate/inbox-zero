import { NextResponse } from "next/server";
import { getComposeSignature } from "@/utils/email/compose-signature";
import type { Logger } from "@/utils/logger";
import { isPersonalRavenDriveReady } from "@/utils/mcp/drive-folders";
import { withEmailAccount } from "@/utils/middleware";

export type GetSignatureResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withEmailAccount("user/signature", async (request) => {
  const { emailAccountId, userId, email } = request.auth;
  const result = await getData({
    emailAccountId,
    userId,
    email,
    logger: request.logger,
  });
  return NextResponse.json(result, {
    headers: { "Cache-Control": "no-store" },
  });
});

async function getData({
  emailAccountId,
  userId,
  email,
  logger,
}: {
  emailAccountId: string;
  userId: string;
  email: string;
  logger: Logger;
}) {
  const [signature, ravenDriveReady] = await Promise.all([
    getComposeSignature({ emailAccountId, userId, logger }),
    isPersonalRavenDriveReady({ userId, email }).catch(() => false),
  ]);
  return { ...signature, ravenDriveReady };
}
