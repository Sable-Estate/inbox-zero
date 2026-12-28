import type { ImapAccountSettings } from "@/utils/imap/connection";
import prisma from "@/utils/prisma";
import { INITIAL_MAIL_SPLITS } from "@/utils/split-inbox/initial-splits";

export async function loadImapAccount(emailAccountId: string) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      email: true,
      timezone: true,
      imapConnection: true,
      account: { select: { disconnectedAt: true } },
    },
  });
  const connection = emailAccount?.imapConnection;
  if (!(emailAccount && connection?.password)) return null;
  const settings: ImapAccountSettings = {
    username: connection.username,
    password: connection.password,
    imap: {
      host: connection.imapHost,
      port: connection.imapPort,
      security: connection.imapSecurity as "tls" | "starttls",
    },
    smtp: {
      host: connection.smtpHost,
      port: connection.smtpPort,
      security: connection.smtpSecurity as "tls" | "starttls",
    },
  };
  return {
    disconnected: !!emailAccount.account?.disconnectedAt,
    ownerEmail: emailAccount.email,
    timeZone: emailAccount.timezone ?? undefined,
    settings,
  };
}

function connectionData(settings: ImapAccountSettings) {
  return {
    username: settings.username,
    password: settings.password,
    imapHost: settings.imap.host,
    imapPort: settings.imap.port,
    imapSecurity: settings.imap.security,
    smtpHost: settings.smtp.host,
    smtpPort: settings.smtp.port,
    smtpSecurity: settings.smtp.security,
  };
}

export class ImapAccountConflictError extends Error {
  constructor() {
    super("This address cannot be linked to your account");
    this.name = "ImapAccountConflictError";
  }
}

/**
 * Saves a mailbox whose settings were already tested. The password is written
 * by its own top-level call so it is encrypted like the other tokens.
 */
export async function saveImapMailbox({
  userId,
  email,
  settings,
  name,
}: {
  userId: string;
  email: string;
  settings: ImapAccountSettings;
  name?: string | null;
}): Promise<{ emailAccountId: string; created: boolean }> {
  const normalized = email.trim().toLowerCase();
  const existing = await prisma.emailAccount.findUnique({
    where: { email: normalized },
    select: { id: true, userId: true, account: { select: { provider: true } } },
  });
  if (existing) {
    // Another person's mailbox, or one linked through another provider, is
    // never taken over.
    if (existing.userId !== userId || existing.account.provider !== "imap") {
      throw new ImapAccountConflictError();
    }
    await updateImapConnection({
      userId,
      emailAccountId: existing.id,
      settings,
    });
    return { emailAccountId: existing.id, created: false };
  }

  const created = await prisma.emailAccount.create({
    data: {
      email: normalized,
      name: name ?? null,
      user: { connect: { id: userId } },
      account: {
        create: {
          userId,
          provider: "imap",
          providerAccountId: normalized,
          type: "imap",
        },
      },
      mailSplits: {
        create: INITIAL_MAIL_SPLITS.map((split, order) => ({
          ...split,
          order,
        })),
      },
    },
    select: { id: true, accountId: true },
  });
  try {
    await prisma.imapConnection.create({
      data: { emailAccountId: created.id, ...connectionData(settings) },
    });
  } catch (error) {
    await prisma.emailAccount
      .delete({ where: { id: created.id } })
      .catch(() => {});
    await prisma.account
      .delete({ where: { id: created.accountId } })
      .catch(() => {});
    throw error;
  }
  return { emailAccountId: created.id, created: true };
}

/** Reconnect: a new password (and, when needed, new servers) for a mailbox the person owns. */
export async function updateImapConnection({
  userId,
  emailAccountId,
  settings,
}: {
  userId: string;
  emailAccountId: string;
  settings: ImapAccountSettings;
}) {
  const owned = await prisma.emailAccount.findFirst({
    where: { id: emailAccountId, userId, account: { provider: "imap" } },
    select: { id: true, accountId: true },
  });
  if (!owned) throw new ImapAccountConflictError();
  await prisma.imapConnection.upsert({
    where: { emailAccountId },
    create: { emailAccountId, ...connectionData(settings) },
    update: {
      ...connectionData(settings),
      syncBackoffUntil: null,
    },
  });
  await prisma.account.update({
    where: { id: owned.accountId },
    data: { disconnectedAt: null },
  });
}

/** Only the owner gets the mailbox's address and server names, never the password. */
export async function getImapServersForUser({
  userId,
  emailAccountId,
}: {
  userId: string;
  emailAccountId: string;
}) {
  const emailAccount = await prisma.emailAccount.findFirst({
    where: { id: emailAccountId, userId, account: { provider: "imap" } },
    select: {
      email: true,
      imapConnection: {
        select: {
          username: true,
          imapHost: true,
          imapPort: true,
          imapSecurity: true,
          smtpHost: true,
          smtpPort: true,
          smtpSecurity: true,
        },
      },
    },
  });
  return emailAccount?.imapConnection
    ? { email: emailAccount.email, ...emailAccount.imapConnection }
    : null;
}
