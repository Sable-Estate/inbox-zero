import prisma from "@/utils/prisma";
import {
  emailAccountWithAiSelect,
  type EmailAccountWithAI,
} from "@/utils/llms/types";
import type { Prisma } from "@/generated/prisma/client";
import type { DraftReplyConfidence } from "@/generated/prisma/enums";
import { env } from "@/env";

const emailAccountWithAiAndTokensSelect = {
  ...emailAccountWithAiSelect,
  account: {
    select: {
      access_token: true,
      refresh_token: true,
      expires_at: true,
      provider: true,
    },
  },
} satisfies Prisma.EmailAccountSelect;

export type EmailAccountWithAIAndTokens = Prisma.EmailAccountGetPayload<{
  select: typeof emailAccountWithAiAndTokensSelect;
}> & {
  tokens: {
    access_token: string | null;
    refresh_token: string | null;
    expires_at: number | null;
  };
};

export async function getEmailAccountWithAi({
  emailAccountId,
}: {
  emailAccountId: string;
}): Promise<(EmailAccountWithAI & { name: string | null }) | null> {
  return prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      ...emailAccountWithAiSelect,
      name: true,
    },
  });
}

export type EmailAccountForRuleExecution = EmailAccountWithAI & {
  name: string | null;
  draftReplyConfidence: DraftReplyConfidence;
};

export async function getEmailAccountForRuleExecution({
  emailAccountId,
}: {
  emailAccountId: string;
}): Promise<EmailAccountForRuleExecution | null> {
  return prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      ...emailAccountWithAiSelect,
      name: true,
      draftReplyConfidence: true,
    },
  });
}

export async function getEmailAccountWithAiAndTokens({
  emailAccountId,
}: {
  emailAccountId: string;
}): Promise<EmailAccountWithAIAndTokens | null> {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: emailAccountWithAiAndTokensSelect,
  });

  if (!emailAccount) return null;

  return {
    ...emailAccount,
    tokens: {
      ...emailAccount.account,
      expires_at: emailAccount.account.expires_at?.getTime() ?? null,
    },
  };
}

export async function getUserPremium({ userId }: { userId: string }) {
  if (env.NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS) {
    return { lemonSqueezyRenewsAt: null, stripeSubscriptionStatus: "active" };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { premium: true },
  });

  return user?.premium || null;
}

export async function getWritingStyle({
  emailAccountId,
}: {
  emailAccountId: string;
}) {
  const writingStyle = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { writingStyle: true },
  });

  return writingStyle?.writingStyle || null;
}
