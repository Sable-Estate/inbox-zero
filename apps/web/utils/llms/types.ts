import type { Prisma } from "@/generated/prisma/client";

export type UserAIFields = Prisma.UserGetPayload<{
  select: {
    aiProvider: true;
    aiModel: true;
    aiApiKey: true;
  };
}>;

export const emailAccountWithAiSelect = {
  id: true,
  userId: true,
  email: true,
  about: true,
  multiRuleSelectionEnabled: true,
  aiLabelsEnabled: true,
  sensitiveDataPolicy: true,
  timezone: true,
  calendarBookingLink: true,
  user: {
    select: {
      aiProvider: true,
      aiModel: true,
      aiApiKey: true,
    },
  },
  account: {
    select: {
      provider: true,
    },
  },
} satisfies Prisma.EmailAccountSelect;

export type EmailAccountWithAI = Prisma.EmailAccountGetPayload<{
  select: typeof emailAccountWithAiSelect;
}>;
