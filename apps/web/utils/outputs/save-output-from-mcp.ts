import { env } from "@/env";
import type { Logger } from "@/utils/logger";
import { listMcpEmailAccounts } from "@/utils/mcp/account-selection";
import { prefixPath } from "@/utils/path";
import prisma from "@/utils/prisma";
import { hashOutputRequestKey } from "./hash-request-key";
import { resolveOutputSources, type RawOutputSource } from "./resolve-sources";
import { saveOutput } from "./save-output";

const AI_APP_FALLBACK_NAME = "AI app";

export async function saveOutputFromMcp({
  userId,
  clientId,
  title,
  text,
  sources,
  logger,
}: {
  userId: string;
  clientId: string | undefined;
  title: string;
  text: string;
  sources: RawOutputSource[];
  logger: Logger;
}): Promise<{ outputId: string; href?: string }> {
  const resolvedSources = await resolveOutputSources({
    userId,
    sources,
    logger,
  });

  const requestKey = hashOutputRequestKey({
    userId,
    clientId,
    title,
    text,
    sources,
  });

  const appName = await resolveAppName(clientId);

  const output = await saveOutput({
    userId,
    requestKey,
    title,
    text,
    appName,
    madeAt: new Date(),
    sources: resolvedSources,
  });

  const emailAccountId =
    resolvedSources.find((source) => source.emailAccountId)?.emailAccountId ??
    (await listMcpEmailAccounts(userId))[0]?.id;
  if (!emailAccountId) return { outputId: output.id };

  const path = prefixPath(emailAccountId, `/outputs/${output.id}`);
  return { outputId: output.id, href: `${env.NEXT_PUBLIC_BASE_URL}${path}` };
}

export async function resolveAppName(clientId: string | undefined) {
  if (!clientId) return AI_APP_FALLBACK_NAME;
  const client = await prisma.oauthClient.findUnique({
    where: { clientId },
    select: { name: true },
  });
  return client?.name || AI_APP_FALLBACK_NAME;
}
