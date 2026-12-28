import { decodeJwt } from "jose";
import prisma from "@/utils/prisma";
import type { RavenIdentity } from "@/utils/raven/sso-assertion";

// Only the person's own sign-in address proves who they are: a linked mailbox
// at another address (shared or a colleague's) is left out, and so is a
// disconnected account. EmailAccount.email is unique, so the list stays small.
export async function getRavenIdentities(
  userId: string,
  signInEmail: string,
): Promise<RavenIdentity[]> {
  const accounts = await prisma.account.findMany({
    where: {
      userId,
      provider: { in: ["google", "microsoft"] },
      disconnectedAt: null,
      emailAccount: { isNot: null },
    },
    select: {
      provider: true,
      providerAccountId: true,
      id_token: true,
      emailAccount: { select: { email: true } },
    },
  });

  const ownEmail = signInEmail.trim().toLowerCase();
  const identities: RavenIdentity[] = [];
  for (const account of accounts) {
    if (account.emailAccount?.email.trim().toLowerCase() !== ownEmail) continue;

    if (account.provider === "google") {
      identities.push({
        provider: "google",
        subject: account.providerAccountId,
        tenant: "",
      });
      continue;
    }

    // Old rows are keyed on another id; only an id_token whose oid matches the
    // stored key, with a known tenant, proves the Microsoft identity.
    if (!account.id_token) continue;
    let claims: ReturnType<typeof decodeJwt>;
    try {
      claims = decodeJwt(account.id_token);
    } catch {
      continue;
    }
    const oid = typeof claims.oid === "string" ? claims.oid : null;
    const tid = typeof claims.tid === "string" ? claims.tid : null;
    if (!oid || !tid || oid !== account.providerAccountId) continue;
    identities.push({ provider: "microsoft", subject: oid, tenant: tid });
  }
  return identities;
}
