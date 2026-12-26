import prisma from "@/utils/prisma";

export async function getSwitchedOnReplyRules(emailAccountIds: string[]) {
  if (!emailAccountIds.length) return { toReply: false, awaitingReply: false };
  const rules = await prisma.rule.findMany({
    where: {
      emailAccountId: { in: emailAccountIds },
      enabled: true,
      systemType: { in: ["TO_REPLY", "AWAITING_REPLY"] },
    },
    select: { systemType: true },
  });
  return {
    toReply: rules.some((rule) => rule.systemType === "TO_REPLY"),
    awaitingReply: rules.some((rule) => rule.systemType === "AWAITING_REPLY"),
  };
}
