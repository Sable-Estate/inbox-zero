import { env } from "@/env";
import prisma from "@/utils/prisma";
import { verifyOutlookAddInToken } from "@/utils/mail-add-ins/outlook-token";
import { issueSentMessageOpenAddress } from "@/utils/email/sent-message-open/sent-message-open-address.server";

export const dynamic = "force-dynamic";

// The answer is the picture address or nothing. No line is logged: the request
// carries a person's sign-in and the answer carries a token.
export async function POST(request: Request) {
  if (!env.MICROSOFT_ADDIN_CLIENT_ID) {
    return new Response(null, { status: 404 });
  }
  try {
    const bearer = request.headers
      .get("authorization")
      ?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!bearer) return empty();

    const person = await verifyOutlookAddInToken(bearer);
    if (!person) return empty();

    const account = await prisma.account.findUnique({
      where: {
        provider_providerAccountId: {
          provider: "microsoft",
          providerAccountId: person.oid,
        },
      },
      select: { emailAccount: { select: { id: true } } },
    });
    if (!account?.emailAccount) return empty();

    const address = await issueSentMessageOpenAddress(account.emailAccount.id);
    if (!address) return empty();

    return new Response(address, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return empty();
  }
}

function empty() {
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
}
