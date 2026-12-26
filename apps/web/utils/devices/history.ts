import prisma from "@/utils/prisma";
import { describeDevice } from "@/utils/devices/describe-device";

export const HISTORY_PAGE_SIZE = 20;

export async function getSignInHistory({
  userId,
  cursor,
}: {
  userId: string;
  cursor?: string | null;
}) {
  const rows = await prisma.signInLog.findMany({
    where: { userId },
    select: {
      id: true,
      createdAt: true,
      event: true,
      method: true,
      ipAddress: true,
      userAgent: true,
      appName: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: HISTORY_PAGE_SIZE + 1,
    ...(cursor && { cursor: { id: cursor }, skip: 1 }),
  });

  const page = rows.slice(0, HISTORY_PAGE_SIZE);
  return {
    items: page.map((row) => ({
      id: row.id,
      at: row.createdAt.toISOString(),
      event: row.event,
      method: row.method,
      ipAddress: row.ipAddress,
      device: describeDevice(row.userAgent),
      appName: row.appName,
    })),
    nextCursor:
      rows.length > HISTORY_PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
  };
}
