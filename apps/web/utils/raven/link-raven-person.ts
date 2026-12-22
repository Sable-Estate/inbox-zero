import prisma from "@/utils/prisma";

type RavenCandidate = {
  ravenPersonId: string;
  email: string;
  emailVerified: boolean;
};

// Reasons carry ids and counts only, never email addresses. Never merges silently.
export async function linkRavenPerson({
  userId,
  candidates,
}: {
  userId: string;
  candidates: RavenCandidate[];
}) {
  const existing = await prisma.sharedPersonLink.findUnique({
    where: { userId },
  });
  if (existing) return { status: "kept" as const, link: existing };

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true },
  });
  if (!user) return refuse("user-not-found");
  if (user.emailVerified !== true) return refuse("unverified-email");

  const email = normalize(user.email);
  const matches = candidates.filter(
    (candidate) =>
      candidate.emailVerified && normalize(candidate.email) === email,
  );
  if (matches.length === 0) return refuse("no-match (0 candidates)");
  if (matches.length > 1) {
    const ids = matches.map((match) => match.ravenPersonId).join(", ");
    return refuse(`ambiguous (${matches.length} candidates: ${ids})`);
  }

  const { ravenPersonId } = matches[0];
  const taken = await prisma.sharedPersonLink.findUnique({
    where: { ravenPersonId },
  });
  if (taken) return refuse(`already-linked (${ravenPersonId})`);

  const link = await prisma.sharedPersonLink.create({
    data: { userId, ravenPersonId, matchedBy: "verified-email" },
  });
  return { status: "linked" as const, link };
}

function refuse(reason: string) {
  return { status: "refused" as const, reason };
}

function normalize(email: string) {
  return email.trim().toLowerCase();
}
