import { z } from "zod";
import { auth } from "@/utils/auth";
import prisma from "@/utils/prisma";
import { issueSentMessageOpenAddress } from "@/utils/email/sent-message-open/sent-message-open-address.server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  emailAddress: z.string().trim().min(3).max(320),
});

// The answer is the picture address or nothing. The mailbox address is in the
// body only; no line is logged, because it names a person and the answer holds
// a token.
export async function POST(request: Request) {
  try {
    // Forces a preflight for any page that is not the extension.
    if (!request.headers.get("content-type")?.startsWith("application/json")) {
      return empty();
    }
    const session = await auth(request.headers, { writeCookies: false });
    const userId = session?.user?.id;
    if (!userId) return empty();

    const body = bodySchema.safeParse(await request.json());
    if (!body.success) return empty();

    const mailbox = await prisma.emailAccount.findFirst({
      where: {
        userId,
        email: body.data.emailAddress.toLowerCase(),
        account: { provider: "google" },
      },
      select: { id: true },
    });
    if (!mailbox) return empty();

    const address = await issueSentMessageOpenAddress(mailbox.id);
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
