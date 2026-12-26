import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { EngineHttpError, findContacts } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { getEngineConfig } from "@/utils/engine/config";
import type { EngineContact } from "@/utils/engine/types";
import type { EmailContact } from "@/utils/email/contact";

const logger = createScopedLogger("engine-contacts");

// Typing never waits for the engine: a slow answer is no answer.
const SUGGEST_TIMEOUT_MS = 2500;
const SUGGEST_LIMIT = 20;
const MAX_QUERY_LENGTH = 100;
const MAX_LOOKUPS = 10;

// The person the user is for the engine; null when the link is off or the
// person is not known there. Always found from the signed-in user, never from
// an id the browser sent.
export async function engineSubjectOfUser(
  userId: string,
): Promise<EngineClaimSubject | null> {
  if (!getEngineConfig()) return null;
  const person = await prisma.enginePerson.findFirst({
    where: { userId, retiredAt: null },
    select: { id: true, orgId: true },
  });
  return person ? { personId: person.id, orgId: person.orgId } : null;
}

// People written to first, then those kept in an address book, then the rest;
// never an automatic sender and never the person themselves.
export async function suggestEngineContacts({
  userId,
  query,
}: {
  userId: string;
  query: string;
}): Promise<EmailContact[]> {
  const text = query.trim();
  if (!text || text.length > MAX_QUERY_LENGTH) return [];
  const subject = await engineSubjectOfUser(userId);
  if (!subject) return [];
  try {
    const { contacts } = await findContacts(
      subject,
      { words: text, limit: SUGGEST_LIMIT },
      { timeoutMs: SUGGEST_TIMEOUT_MS },
    );
    return suggestionLines(contacts);
  } catch (error) {
    logger.warn("Engine contacts not available", { error: errorCode(error) });
    return [];
  }
}

export type LinkedinLookup = {
  contactId: string;
  linkedin: EngineContact["linkedin"];
};

// The LinkedIn address of each person of an opened email, by exact address.
export async function lookupContactLinkedin({
  userId,
  addresses,
}: {
  userId: string;
  addresses: string[];
}): Promise<Record<string, LinkedinLookup>> {
  const subject = await engineSubjectOfUser(userId);
  if (!subject) return {};
  const unique = [
    ...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean)),
  ].slice(0, MAX_LOOKUPS);
  const found: Record<string, LinkedinLookup> = {};
  await Promise.all(
    unique.map(async (address) => {
      try {
        const { contacts } = await findContacts(
          subject,
          { address },
          { timeoutMs: SUGGEST_TIMEOUT_MS },
        );
        const contact = contacts.find((c) =>
          c.addresses.some((a) => a.toLowerCase() === address),
        );
        if (contact && !contact.me)
          found[address] = {
            contactId: contact.id,
            linkedin: contact.linkedin,
          };
      } catch (error) {
        logger.warn("Engine contact lookup failed", {
          error: errorCode(error),
        });
      }
    }),
  );
  return found;
}

// One line for each email address of a contact, each address once whatever
// its capitals.
function suggestionLines(contacts: EngineContact[]): EmailContact[] {
  const rank = (c: EngineContact) => (c.written_to ? 0 : c.saved ? 1 : 2);
  const seen = new Set<string>();
  const lines: EmailContact[] = [];
  contacts
    .filter((c) => !c.automatic && !c.me)
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .forEach(({ c }) => {
      for (const address of c.addresses) {
        const key = address.toLowerCase();
        if (!address.includes("@") || seen.has(key)) continue;
        seen.add(key);
        lines.push({
          emailAddress: address,
          ...(c.name ? { name: c.name } : {}),
        });
      }
    });
  return lines;
}

function errorCode(error: unknown) {
  return error instanceof EngineHttpError
    ? `${error.status} ${error.code}`
    : error instanceof Error
      ? error.name
      : "error";
}
