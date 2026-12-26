import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import type { ParsedMessage } from "@/utils/types";
import type { ItemRef } from "@/utils/workflows/runner/state";
import type { Mailbox, PersonContext } from "@/utils/workflows/runner/person";
import { isMessageNotFoundError } from "@/utils/email/is-message-not-found-error";
import { createMcpEmailProvider } from "@/utils/mcp/mailbox-budget";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";

export function isMailItem(item: ItemRef) {
  return item.source === "gmail" || item.source === "microsoft_mail";
}

export function mailboxOfItem(person: PersonContext, item: ItemRef) {
  return person.mailboxes.find((m) => m.connectionId === item.connectionId);
}

export function openProvider(
  mailbox: Mailbox,
  logger: Logger,
): Promise<EmailProvider> {
  return createMcpEmailProvider({
    emailAccountId: mailbox.emailAccountId,
    provider: mailbox.provider,
    logger,
  });
}

// A mail that is gone is null; any other trouble is thrown for a later try.
export async function readLiveMail({
  person,
  item,
  logger,
}: {
  person: PersonContext;
  item: ItemRef;
  logger: Logger;
}): Promise<ParsedMessage | null> {
  const mailbox = mailboxOfItem(person, item);
  if (!mailbox) return null;
  try {
    const provider = await openProvider(mailbox, logger);
    return await provider.getMessage(item.itemId);
  } catch (error) {
    if (isMessageNotFoundError(error)) return null;
    throw error;
  }
}

export type RecipientResult =
  | { ok: true; recipients: string[] }
  | { ok: false; code: string };

// `to` is the only source of recipients. `sender` is the From address of the
// mail that started the run, never its Reply-To.
export function resolveRecipients({
  to,
  sendingMailbox,
  target,
  ownAddresses,
}: {
  to: string[];
  sendingMailbox: Mailbox;
  target: ParsedMessage | null;
  ownAddresses: Set<string>;
}): RecipientResult {
  const out: string[] = [];
  for (const entry of to) {
    const word = entry.trim().toLowerCase();
    if (word === "me") {
      out.push(sendingMailbox.email);
    } else if (word === "sender") {
      if (!target) return { ok: false, code: "no_sender" };
      out.push(extractEmailAddress(target.headers.from));
    } else if (word === "thread") {
      if (!target) return { ok: false, code: "no_sender" };
      const people = [
        target.headers.from,
        target.headers.to,
        target.headers.cc,
      ].flatMap((h) => (h ? splitRecipientList(h) : []));
      for (const person of people) {
        const address = extractEmailAddress(person);
        if (!ownAddresses.has(address.toLowerCase())) out.push(address);
      }
    } else if (word === "channel") {
      return { ok: false, code: "not_available_yet" };
    } else {
      out.push(entry.trim());
    }
  }
  const unique = [...new Map(out.map((a) => [a.toLowerCase(), a])).values()];
  return unique.length
    ? { ok: true, recipients: unique }
    : { ok: false, code: "no_sender" };
}

export function sameRecipients(a: string[], b: string[]) {
  const norm = (list: string[]) =>
    [...new Set(list.map((x) => x.toLowerCase()))].sort().join("\n");
  return norm(a) === norm(b);
}
