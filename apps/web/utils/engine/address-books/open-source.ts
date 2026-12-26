import { env } from "@/env";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  getGmailClientForEmail,
  getOutlookClientForEmail,
} from "@/utils/email-account-client";
import { googleBookSource } from "@/utils/engine/address-books/google";
import { microsoftBookSource } from "@/utils/engine/address-books/microsoft";
import type { OpenBookSource } from "@/utils/engine/address-books/sync";
import {
  getAccessTokenFromClient,
  getContactsClient,
} from "@/utils/gmail/client";

const logger = createScopedLogger("engine-address-books");

export const openBookSource: OpenBookSource = async (connection) => {
  const account = await prisma.emailAccount.findUniqueOrThrow({
    where: { id: connection.sourceRowId },
    select: {
      account: { select: { scope: true } },
    },
  });
  const grantedScope = account.account.scope;

  if (connection.source === "gmail") {
    const gmail = await getGmailClientForEmail({
      emailAccountId: connection.sourceRowId,
      logger,
    });
    const people = getContactsClient({
      accessToken: getAccessTokenFromClient(gmail),
    });
    return googleBookSource({
      people,
      grantedScope: env.NEXT_PUBLIC_CONTACTS_ENABLED ? grantedScope : null,
      otherEnabled: env.NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED,
    });
  }
  const client = await getOutlookClientForEmail({
    emailAccountId: connection.sourceRowId,
    logger,
  });
  return microsoftBookSource({
    client,
    emailAccountId: connection.sourceRowId,
    grantedScope: env.NEXT_PUBLIC_CONTACTS_ENABLED ? grantedScope : null,
  });
};
