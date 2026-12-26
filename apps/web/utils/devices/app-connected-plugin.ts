import { createAuthMiddleware } from "better-auth/api";
import prisma from "@/utils/prisma";
import { getRequestDevice } from "@/utils/devices/request-device";
import { recordSignInEvent } from "@/utils/devices/sign-in-log";

// An AI app is connected once the person accepts on the consent step.
export function appConnectedLogPlugin() {
  return {
    id: "app-connected-log",
    hooks: {
      after: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === "/oauth2/consent",
          handler: createAuthMiddleware(async (ctx) => {
            await logAppConnected({
              userId: ctx.context.session?.user.id,
              body: ctx.body,
              failed: ctx.context.returned instanceof Error,
              headers: ctx.request?.headers ?? new Headers(),
            });
          }),
        },
      ],
    },
  };
}

export async function logAppConnected({
  userId,
  body,
  failed,
  headers,
}: {
  userId: string | undefined;
  body: { accept?: boolean; oauth_query?: string } | null | undefined;
  failed: boolean;
  headers: Headers;
}) {
  const clientId = new URLSearchParams(body?.oauth_query ?? "").get(
    "client_id",
  );
  if (failed || !body?.accept || !userId || !clientId) return;

  const appName = await findAppName(clientId);

  await recordSignInEvent({
    userId,
    event: "APP_CONNECTED",
    method: "CONNECTOR",
    appName,
    ...getRequestDevice(headers),
  });
}

async function findAppName(clientId: string) {
  try {
    const client = await prisma.oauthClient.findFirst({
      where: { clientId },
      select: { name: true },
    });
    return client?.name || "AI app";
  } catch {
    return "AI app";
  }
}
