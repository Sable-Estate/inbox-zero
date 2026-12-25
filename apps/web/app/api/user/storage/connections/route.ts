import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { env } from "@/env";

export type GetStorageConnectionsResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withEmailAccount(
  "user/storage/connections",
  async (request) => {
    return NextResponse.json(await getData(request.auth.emailAccountId));
  },
);

async function getData(emailAccountId: string) {
  const connections = await prisma.storageConnection.findMany({
    where: { emailAccountId, isConnected: true },
    select: { id: true, provider: true, email: true },
  });
  return {
    connections,
    available: {
      dropbox: env.STORAGE_DROPBOX_ENABLED,
      box: env.STORAGE_BOX_ENABLED,
    },
  };
}
