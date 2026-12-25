import { createManagedOutlookSubscription } from "@/utils/outlook/subscription-manager";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { getWebhookEmailAccount } from "@/utils/webhook/validate-webhook-account";
import type { OutlookWebhookNotification } from "@/utils/webhook/outlook/types";

/** Events that tell of notices we didn't get. The webhook asks for a check before it answers. */
export function tellsOfMissedMail({
  lifecycleEvent,
}: OutlookWebhookNotification) {
  return (
    lifecycleEvent === "missed" || lifecycleEvent === "subscriptionRemoved"
  );
}

export async function processOutlookLifecycleNotification({
  notification,
  logger,
}: {
  notification: Extract<
    OutlookWebhookNotification,
    { lifecycleEvent?: string | undefined }
  >;
  logger: Logger;
}) {
  if (!notification.lifecycleEvent) return;

  const emailAccount = await getWebhookEmailAccount(
    {
      watchEmailsSubscriptionId: notification.subscriptionId,
    },
    logger,
  );

  const log = logger.with({
    lifecycleEvent: notification.lifecycleEvent,
    email: emailAccount?.email,
    emailAccountId: emailAccount?.id,
  });

  if (!emailAccount) {
    log.warn(
      "Skipping Outlook lifecycle notification because account was not found",
    );
    return;
  }

  switch (notification.lifecycleEvent) {
    case "missed": {
      log.warn("Received Outlook lifecycle missed notification");
      return;
    }

    case "subscriptionRemoved": {
      log.warn("Received Outlook lifecycle subscription removed notification");
      // If no new one can be created, the renewal has to see that this one has
      // ended, although its stored end is days away.
      await prisma.emailAccount.updateMany({
        where: {
          id: emailAccount.id,
          watchEmailsSubscriptionId: notification.subscriptionId,
          watchEmailsExpirationDate: { gt: new Date() },
        },
        data: { watchEmailsExpirationDate: new Date() },
      });
      await createManagedOutlookSubscription({
        emailAccountId: emailAccount.id,
        logger: log,
        forceRefresh: true,
      });
      return;
    }

    case "reauthorizationRequired": {
      log.warn(
        "Received Outlook lifecycle reauthorization required notification",
      );
      await createManagedOutlookSubscription({
        emailAccountId: emailAccount.id,
        logger: log,
        forceRefresh: true,
      });
      return;
    }

    default:
      log.warn("Unhandled Outlook lifecycle event");
  }
}
