import { SafeError } from "@/utils/error";
import {
  getUserTier,
  hasAiAccess,
  isPremiumRecord,
  premiumEntitlementSelect,
} from "@/utils/premium";
import prisma from "@/utils/prisma";
import { emailAccountWithAiSelect } from "@/utils/llms/types";

export async function validateUserAndAiAccess({
  emailAccountId,
}: {
  emailAccountId: string;
}) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      ...emailAccountWithAiSelect,
      user: {
        select: {
          aiProvider: true,
          aiModel: true,
          aiApiKey: true,
          premium: {
            select: premiumEntitlementSelect,
          },
        },
      },
    },
  });
  if (!emailAccount) throw new SafeError("User not found");

  const isUserPremium = isPremiumRecord(emailAccount.user.premium);
  if (!isUserPremium) throw new SafeError("Please upgrade for AI access", 403);

  const userHasAiAccess = hasAiAccess(
    getUserTier(emailAccount.user.premium),
    !!emailAccount.user.aiApiKey,
  );
  if (!userHasAiAccess)
    throw new SafeError("Please upgrade for AI access", 403);

  return { emailAccount };
}
