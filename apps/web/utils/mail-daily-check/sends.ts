import { createHash } from "node:crypto";
import prisma from "@/utils/prisma";
import { internalDateToDate } from "@/utils/date";
import { createEmailProvider } from "@/utils/email/provider";
import { isImapProvider } from "@/utils/email/provider-types";
import type { EmailProvider } from "@/utils/email/types";
import { isMessageNotFoundError } from "@/utils/email/is-message-not-found-error";
import { isOutlookItemNotFoundError } from "@/utils/error";
import { extractErrorInfo as extractGmailErrorInfo } from "@/utils/gmail/retry";
import { extractErrorInfo as extractOutlookErrorInfo } from "@/utils/outlook/retry";
import type { ParsedMessage } from "@/utils/types";
import {
  chunk,
  ensureTime,
  listMessageIds,
  OutOfTimeError,
  type RunContext,
} from "@/utils/mail-daily-check/context";
import { LOOKUP_CHUNK } from "@/utils/mail-daily-check/arrived";
import type { CheckWindow } from "@/utils/mail-daily-check/window";

const GET_MESSAGES_AT_ONCE = 5;
const READ_BATCH = 50;

export type Mailbox = { emailAccountId: string; provider: EmailProvider };

type OtherMailbox = { emailAccountId: string; providerName: string };

type OtherMailboxes = {
  list: () => Promise<OtherMailbox[]>;
  open: (other: OtherMailbox) => Promise<Mailbox | { error: unknown }>;
};

type Lookup =
  | { status: "found"; mailbox: Mailbox }
  | { status: "not-found" }
  | { status: "not-in-imap" }
  | { status: "unknown"; error: unknown };

/**
 * Asks the provider for each id of a send that the Sent list doesn't show,
 * the home mailbox first and then the other mailboxes of the user. Each
 * finished send is handed to `onSend`; a send that can't be asked is handed
 * over with its error and counts nothing. A send that no other mailbox holds
 * but an IMAP mailbox of the user might is handed over as `notInImap`.
 */
export async function checkSends({
  ctx,
  home,
  userId,
  messageIds,
  window,
  onSend,
  onSender,
  logger,
}: {
  ctx: RunContext;
  home: Mailbox;
  userId: string;
  messageIds: string[];
  window: CheckWindow;
  onSend: (result: {
    notFound: boolean;
    notInImap?: boolean;
    error?: unknown;
  }) => void;
  onSender: (mailbox: Mailbox) => void;
  logger: RunContext["logger"];
}) {
  const homeSent = await listMessageIds({
    ctx,
    emailAccountId: home.emailAccountId,
    provider: home.provider,
    folder: "sent",
    after: window.from,
  });
  const others = createOtherMailboxes({ ctx, home, userId, window, logger });

  const missing: string[] = [];
  for (const id of messageIds) {
    if (homeSent.has(id)) onSender(home);
    else missing.push(id);
  }
  // Counted as found in the Sent list; no error can come from them.
  for (let i = 0; i < messageIds.length - missing.length; i++) {
    onSend({ notFound: false });
  }

  for (const batch of chunk(missing, GET_MESSAGES_AT_ONCE)) {
    ensureTime(ctx);
    const results = await Promise.all(
      batch.map((id) => lookUp(ctx, id, home, others)),
    );
    for (const result of results) {
      if (result.status === "found") {
        onSender(result.mailbox);
        onSend({ notFound: false });
      } else if (result.status === "not-found") {
        onSend({ notFound: true });
      } else if (result.status === "not-in-imap") {
        onSend({ notFound: false, notInImap: true });
      } else {
        if (result.error instanceof OutOfTimeError) throw result.error;
        onSend({ notFound: false, error: result.error });
      }
    }
  }
}

async function lookUp(
  ctx: RunContext,
  messageId: string,
  home: Mailbox,
  others: OtherMailboxes,
): Promise<Lookup> {
  // The Sent list of the home mailbox was read in this run already.
  const asked = await ask(ctx, home, messageId);
  if (asked !== "not-found") return result(asked, home);

  let imapLeft = false;
  for (const candidate of await others.list()) {
    // The daily check doesn't read IMAP mailboxes yet.
    if (isImapProvider(candidate.providerName)) {
      imapLeft = true;
      continue;
    }
    const mailbox = await others.open(candidate);
    if ("error" in mailbox) return { status: "unknown", error: mailbox.error };
    const answer = await ask(ctx, mailbox, messageId);
    if (answer !== "not-found") return result(answer, mailbox);
  }
  return { status: imapLeft ? "not-in-imap" : "not-found" };
}

function result(
  answer: "found" | { error: unknown },
  mailbox: Mailbox,
): Lookup {
  return answer === "found"
    ? { status: "found", mailbox }
    : { status: "unknown", error: answer.error };
}

async function ask(
  ctx: RunContext,
  { emailAccountId, provider }: Mailbox,
  messageId: string,
): Promise<"found" | "not-found" | { error: unknown }> {
  try {
    await ctx.call({ emailAccountId, providerName: provider.name }, () =>
      provider.getMessage(messageId, { format: "metadata" }),
    );
    return "found";
  } catch (error) {
    return isNotThere(error) ? "not-found" : { error };
  }
}

// A mailbox may refuse the id of another mailbox or provider as malformed.
// Only mailboxes whose Sent folder answered in this run are asked, so a 400
// here is not a failed sign-in.
function isNotThere(error: unknown) {
  if (isMessageNotFoundError(error) || isOutlookItemNotFoundError(error)) {
    return true;
  }
  const statuses = [
    extractGmailErrorInfo(error).status,
    extractOutlookErrorInfo(error).status,
  ];
  return statuses.some((status) => status === 400 || status === 404);
}

function createOtherMailboxes({
  ctx,
  home,
  userId,
  window,
  logger,
}: {
  ctx: RunContext;
  home: Mailbox;
  userId: string;
  window: CheckWindow;
  logger: RunContext["logger"];
}): OtherMailboxes {
  let others: Promise<OtherMailbox[]> | null = null;
  const opened = new Map<string, Promise<Mailbox | { error: unknown }>>();

  const openNew = async ({ emailAccountId, providerName }: OtherMailbox) => {
    try {
      ensureTime(ctx);
      const target = { emailAccountId, providerName };
      const provider = await ctx.call(target, () =>
        createEmailProvider({
          emailAccountId,
          provider: providerName,
          logger,
        }),
      );
      // One page is enough to know that the mailbox answers.
      await ctx.call(target, () =>
        provider.getMessageIdsInFolder({
          folder: "sent",
          after: window.from,
          maxResults: 1,
        }),
      );
      return { emailAccountId, provider };
    } catch (error) {
      return { error };
    }
  };

  return {
    list() {
      others ??= prisma.emailAccount
        .findMany({
          where: { userId, id: { not: home.emailAccountId } },
          select: { id: true, account: { select: { provider: true } } },
        })
        .then((accounts) =>
          accounts.map(({ id, account }) => ({
            emailAccountId: id,
            providerName: account.provider,
          })),
        );
      return others;
    },
    open(other) {
      let result = opened.get(other.emailAccountId);
      if (!result) {
        result = openNew(other);
        opened.set(other.emailAccountId, result);
      }
      return result;
    },
  };
}

/**
 * The sent mail of a mailbox in the window that no stored send knows, in a
 * group of copies of which another is known. Fingerprints stay in memory.
 */
export async function countUnknownCopies({
  ctx,
  mailbox,
  userId,
  window,
}: {
  ctx: RunContext;
  mailbox: Mailbox;
  userId: string;
  window: CheckWindow;
}) {
  const listed = await listMessageIds({
    ctx,
    emailAccountId: mailbox.emailAccountId,
    provider: mailbox.provider,
    folder: "sent",
    after: window.from,
  });
  const messages: ParsedMessage[] = [];
  for (const ids of chunk([...listed.keys()], READ_BATCH)) {
    ensureTime(ctx);
    messages.push(
      ...(await ctx.call(
        {
          emailAccountId: mailbox.emailAccountId,
          providerName: mailbox.provider.name,
        },
        () => mailbox.provider.getMessagesBatch(ids),
      )),
    );
  }
  const inWindow = messages.filter((message) => {
    const sentAt = internalDateToDate(message.internalDate ?? message.date);
    return sentAt >= window.from && sentAt <= window.to;
  });
  if (inWindow.length < 2) return 0;

  ensureTime(ctx);
  const known = await findKnownIds(
    userId,
    inWindow.map(({ id }) => id),
  );
  const groups = new Map<string, { known: number; unknown: number }>();
  for (const message of inWindow) {
    const key = fingerprint(message);
    const group = groups.get(key) ?? { known: 0, unknown: 0 };
    if (known.has(message.id)) group.known++;
    else group.unknown++;
    groups.set(key, group);
  }
  let twice = 0;
  for (const { known: knownCopies, unknown } of groups.values()) {
    if (knownCopies > 0) twice += unknown;
  }
  return twice;
}

/** Any mailbox of the user, at any time: so a send at the edge isn't a double. */
async function findKnownIds(userId: string, ids: string[]) {
  const known = new Set<string>();
  for (const part of chunk(ids, LOOKUP_CHUNK)) {
    const actions = await prisma.executedAction.findMany({
      where: {
        sentMessageIds: { hasSome: part },
        executedRule: { emailAccount: { userId } },
      },
      select: { sentMessageIds: true },
    });
    const operations = await prisma.$queryRaw<{ id: string }[]>`
      SELECT o."result"->>'messageId' AS id FROM "EmailSendOperation" o
      JOIN "EmailAccount" a ON a."id" = o."emailAccountId"
      WHERE a."userId" = ${userId}
        AND o."result"->>'messageId' = ANY(${part}::text[])`;
    for (const { sentMessageIds } of actions) {
      for (const id of sentMessageIds) known.add(id);
    }
    for (const { id } of operations) known.add(id);
  }
  return known;
}

// Link addresses are left out: tracking pictures and file links differ per send.
function fingerprint(message: ParsedMessage) {
  const text = (message.textPlain ?? stripHtml(message.textHtml ?? ""))
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const recipients = [
    message.headers.to,
    message.headers.cc,
    message.headers.bcc,
  ]
    .map((value) => (value ?? "").toLowerCase().replace(/\s+/g, ""))
    .join("|");
  return createHash("sha256")
    .update(
      JSON.stringify([recipients, message.subject.trim().toLowerCase(), text]),
    )
    .digest("hex");
}

function stripHtml(html: string) {
  return html.replace(/<[^>]*>/g, " ");
}
