import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";
import { describeDevice } from "@/utils/devices/describe-device";
import { hashSessionToken } from "@/utils/devices/session-hash";

export async function listSignedInDevices({
  userId,
  currentSessionId,
}: {
  userId: string;
  currentSessionId: string | null;
}) {
  const sessions = await prisma.session.findMany({
    where: { userId, expires: { gt: new Date() } },
    select: { id: true, createdAt: true, userAgent: true },
    orderBy: { createdAt: "desc" },
  });

  return sessions
    .map((session) => ({
      id: session.id,
      signedInAt: session.createdAt,
      device: describeDevice(session.userAgent),
      isCurrent: session.id === currentSessionId,
    }))
    .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
}

export async function signOutDevice({
  userId,
  sessionId,
  currentSessionId,
}: {
  userId: string;
  sessionId: string;
  currentSessionId: string;
}) {
  if (sessionId === currentSessionId) {
    throw new SafeError("This device can't sign itself out here.");
  }
  const session = await prisma.session.findFirst({
    where: { id: sessionId, userId, expires: { gt: new Date() } },
    select: endedSessionSelect,
  });
  if (!session) throw new SafeError("That device is already signed out.");

  await endSessions({ userId, sessions: [session] });
}

export async function signOutOtherDevices({
  userId,
  currentSessionId,
}: {
  userId: string;
  currentSessionId: string;
}) {
  const sessions = await prisma.session.findMany({
    where: {
      userId,
      id: { not: currentSessionId },
      expires: { gt: new Date() },
    },
    select: endedSessionSelect,
  });
  // Phones registered before tokens followed their sign-in have no session of
  // their own; they go with "Sign out all other devices", not a single sign-out.
  await endSessions({ userId, sessions, includeOrphanPushTokens: true });
  return { count: sessions.length };
}

export const endedSessionSelect = {
  id: true,
  sessionToken: true,
  ipAddress: true,
  userAgent: true,
} as const;

export async function endSessions({
  userId,
  sessions,
  includeOrphanPushTokens = false,
}: {
  userId: string;
  includeOrphanPushTokens?: boolean;
  sessions: {
    id: string;
    sessionToken: string;
    ipAddress: string | null;
    userAgent: string | null;
  }[];
}) {
  if (!sessions.length && !includeOrphanPushTokens) return;

  // The history row (with the hash that sends the device to /logout) and the
  // removal go together, so a failure shows instead of half-signing out.
  await prisma.$transaction([
    prisma.signInLog.createMany({
      data: sessions.map((session) => ({
        userId,
        event: "SIGNED_OUT_ELSEWHERE" as const,
        ipAddress: session.ipAddress,
        userAgent: session.userAgent,
        sessionHash: hashSessionToken(session.sessionToken),
      })),
    }),
    // Its push tokens go with the row (cascade), so the phone stops getting notices.
    prisma.session.deleteMany({
      where: { userId, id: { in: sessions.map((session) => session.id) } },
    }),
    ...(includeOrphanPushTokens
      ? [
          prisma.mobilePushToken.deleteMany({
            where: { userId, sessionId: null },
          }),
        ]
      : []),
  ]);
}
