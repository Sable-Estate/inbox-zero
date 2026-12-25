import {
  isGoogleProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import type { Logger } from "@/utils/logger";
import { processHistoryForUser as processGoogleHistoryForUser } from "@/utils/webhook/google/process-history";
import { processHistoryForUser as processOutlookHistoryForUser } from "@/utils/webhook/outlook/process-history";
import {
  getEarliestMailCheckDate,
  requestMailCheck,
} from "@/utils/mail-work/request";
import prisma from "@/utils/prisma";

export async function processProviderHistory({
  provider,
  emailAddress,
  historyId,
  startHistoryId,
  subscriptionId,
  resourceData,
  logger,
}: {
  provider: string;
  emailAddress: string;
  historyId?: number;
  startHistoryId?: number;
  subscriptionId?: string;
  resourceData?: {
    id: string;
    conversationId?: string;
  };
  logger: Logger;
}): Promise<"processed" | "mail-check-started"> {
  if (isGoogleProvider(provider)) {
    await processGoogleHistoryForUser(
      {
        emailAddress,
        historyId: historyId || 0,
      },
      {
        startHistoryId: startHistoryId?.toString(),
      },
      logger,
    );
    return "processed";
  }

  if (isMicrosoftProvider(provider)) {
    if (!resourceData?.id) {
      await requestMailCheck({
        emailAccountId: await getEmailAccountIdOrThrow(emailAddress),
        from: getEarliestMailCheckDate(),
      });
      logger.info("Mail check started");
      return "mail-check-started";
    }

    await (subscriptionId
      ? processOutlookHistoryForUser({
          subscriptionId,
          resourceData,
          logger,
        })
      : processOutlookHistoryForUser({
          emailAddress,
          resourceData,
          logger,
        }));
    return "processed";
  }

  throw new Error(`Unsupported provider: ${provider}`);
}

async function getEmailAccountIdOrThrow(emailAddress: string) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { email: emailAddress.toLowerCase() },
    select: { id: true },
  });

  if (!emailAccount) {
    throw new Error("Email account not found for Outlook history processing");
  }

  return emailAccount.id;
}
