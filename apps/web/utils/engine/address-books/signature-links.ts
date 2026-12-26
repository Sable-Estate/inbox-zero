import { createHash } from "node:crypto";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { dropRowsIfUnlinked } from "@/utils/engine/address-books/sync";
import { addressBooksSupported } from "@/utils/engine/address-books/support";
import {
  readMailBody,
  type ReadMailBody,
} from "@/utils/engine/address-books/signature-mail";
import { linkedinFromSignature } from "@/utils/engine/address-books/signature";
import {
  EngineHttpError,
  findContacts,
  readTimeline,
  sendContactLinks,
} from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { getEngineConfig } from "@/utils/engine/config";
import type { RunClock } from "@/utils/engine/run-clock";
import type { ContactLinkRequest } from "@/utils/engine/types";

const logger = createScopedLogger("engine-signatures");

const HOUR_MS = 60 * 60 * 1000;
// Our choice: a contact again after a week at the earliest, and only when a
// newer email came.
export const REREAD_AFTER_MS = 7 * 24 * HOUR_MS;
// A contact whose email could not be read, or whose address was not taken,
// is looked at again after a day.
const RETRY_AFTER_MS = 24 * HOUR_MS;
const PEOPLE_PER_RUN = 20;
const CONTACTS_PER_PERSON = 10;
const CANDIDATES = 200;
const NEXT_CHECK_MS = 6 * HOUR_MS;

// The end of a cron run, after the address books. Background work: a few
// contacts of each person, one email body each.
export async function runSignatureLinks(
  clock: RunClock,
  readBody: ReadMailBody = readMailBody,
) {
  if (!getEngineConfig()) return { engine: "off" as const };
  const now = clock.now();
  const live = await prisma.engineConnection.findMany({
    where: {
      retiredAt: null,
      signedOut: false,
      source: { in: ["gmail", "microsoft_mail"] },
    },
    select: { personId: true },
    distinct: ["personId"],
  });
  const people = await prisma.enginePerson.findMany({
    where: {
      id: { in: live.map((c) => c.personId) },
      retiredAt: null,
      OR: [{ nextLinkAt: null }, { nextLinkAt: { lte: now } }],
    },
    orderBy: { nextLinkAt: { sort: "asc", nulls: "first" } },
    take: PEOPLE_PER_RUN,
  });
  let links = 0;
  for (const person of people) {
    if (clock.expired()) break;
    try {
      links += await linkPerson(
        { personId: person.id, orgId: person.orgId },
        clock,
        readBody,
      );
    } catch (error) {
      logger.error("Signature links failed", {
        error:
          error instanceof EngineHttpError
            ? `${error.status} ${error.code}`
            : error instanceof Error
              ? error.name
              : "error",
      });
    }
    await prisma.enginePerson.updateMany({
      where: { id: person.id },
      data: { nextLinkAt: new Date(clock.now().getTime() + NEXT_CHECK_MS) },
    });
  }
  return { engine: "on" as const, people: people.length, links };
}

async function linkPerson(
  subject: EngineClaimSubject,
  clock: RunClock,
  readBody: ReadMailBody,
) {
  // Without the routes nothing of this is sent.
  if (!(await addressBooksSupported(subject))) return 0;
  const { contacts } = await findContacts(subject, {
    written_to: true,
    linkedin: "none",
    limit: CANDIDATES,
  });
  const candidates = contacts.filter(
    (c) => !c.automatic && !c.me && c.addresses.length > 0,
  );
  if (candidates.length === 0) return 0;

  const keys = new Map(candidates.map((c) => [c.id, contactKey(c.id)]));
  const seen = await prisma.engineContactLinkRead.findMany({
    where: {
      contactKey: { in: [...keys.values()] },
      connection: { personId: subject.personId },
    },
  });
  const lastRead = new Map(seen.map((r) => [r.contactKey, r]));
  const now = clock.now().getTime();
  // Those never looked at first, then the longest ago.
  const readAt = (id: string) =>
    lastRead.get(keys.get(id) as string)?.readAt.getTime() ?? 0;
  const due = candidates
    .filter((c) => {
      const read = lastRead.get(keys.get(c.id) as string);
      return !read || now - read.readAt.getTime() >= REREAD_AFTER_MS;
    })
    .sort((a, b) => readAt(a.id) - readAt(b.id))
    .slice(0, CONTACTS_PER_PERSON);
  // A contact with no email of theirs still has to be marked as looked at.
  const anchor = await prisma.engineConnection.findFirst({
    where: {
      personId: subject.personId,
      retiredAt: null,
      source: { in: ["gmail", "microsoft_mail"] },
    },
    select: { id: true },
  });

  const wanted: ContactLinkRequest["links"] = [];
  // Marked as read only once the engine has taken what was found.
  const afterSend: {
    remember: () => Promise<void>;
    key: string;
    previous: { connectionId: string; itemId: string | null } | undefined;
  }[] = [];
  for (const contact of due) {
    if (clock.expired()) break;
    const key = keys.get(contact.id) as string;
    const previous = lastRead.get(key);
    try {
      await lookAt(contact, key, previous);
    } catch (error) {
      // One contact must not hold up the others: it waits a day, behind them.
      logger.warn("Signature of a contact not read", {
        error: error instanceof Error ? error.name : "error",
      });
      await rememberRead(
        previous?.connectionId ?? anchor?.id,
        key,
        previous?.itemId ?? null,
        clock,
        previous,
        RETRY_AFTER_MS,
      ).catch(() => undefined);
    }
  }

  async function lookAt(
    contact: (typeof due)[number],
    key: string,
    previous: { connectionId: string; itemId: string | null } | undefined,
  ) {
    const { items } = await readTimeline(subject, { contact: contact.id });
    const newest = items.find((i) => i.direction === "from" && !i.shared);
    const connection = newest
      ? await prisma.engineConnection.findFirst({
          where: {
            id: newest.connection_id,
            personId: subject.personId,
            retiredAt: null,
            signedOut: false,
            source: { in: ["gmail", "microsoft_mail"] },
          },
        })
      : null;
    // No email of theirs, or no newer one than the one read last: nothing.
    if (!newest || !connection || previous?.itemId === newest.item_id) {
      await rememberRead(
        previous?.connectionId ?? connection?.id ?? anchor?.id,
        key,
        previous?.itemId ?? null,
        clock,
      );
      return;
    }
    const body = await readBody(connection, newest.item_id);
    const linkedin = body && !body.list ? linkedinFromSignature(body) : null;
    const remember = () =>
      rememberRead(connection.id, key, newest.item_id, clock, previous);
    if (!linkedin) {
      await remember();
      return;
    }
    const address = addressOfRead(
      contact.addresses,
      newest.address ?? body?.from,
    );
    if (!address) {
      await remember();
      return;
    }
    afterSend.push({ remember, key, previous });
    wanted.push({
      connection_id: connection.id,
      item_id: newest.item_id,
      address,
      linkedin,
    });
  }
  if (wanted.length === 0) return 0;
  let answer: Awaited<ReturnType<typeof sendContactLinks>>;
  try {
    answer = await sendContactLinks(subject, { links: wanted });
  } catch (error) {
    // Not taken: these contacts are looked at again tomorrow, behind the others.
    for (const { key, previous } of afterSend)
      await rememberRead(
        previous?.connectionId ?? anchor?.id,
        key,
        previous?.itemId ?? null,
        clock,
        previous,
        RETRY_AFTER_MS,
      ).catch(() => undefined);
    throw error;
  }
  for (const { remember } of afterSend) await remember();
  return answer.saved;
}

async function rememberRead(
  connectionId: string | undefined,
  contactKey: string,
  itemId: string | null,
  clock: RunClock,
  previous?: { connectionId: string } | undefined,
  retryAfterMs?: number,
) {
  if (!connectionId) return;
  // Marked as read a week less the wait before it is looked at again.
  const readAt = retryAfterMs
    ? new Date(clock.now().getTime() - REREAD_AFTER_MS + retryAfterMs)
    : clock.now();
  if (previous && previous.connectionId !== connectionId)
    await prisma.engineContactLinkRead.deleteMany({
      where: { connectionId: previous.connectionId, contactKey },
    });
  await prisma.engineContactLinkRead.upsert({
    where: { connectionId_contactKey: { connectionId, contactKey } },
    create: { connectionId, contactKey, itemId, readAt },
    update: { itemId, readAt },
  });
  // Unlinked while the email was read: nothing of it stays.
  await dropRowsIfUnlinked(connectionId);
}

// What is kept of a contact is a hash, never the address or the engine's id.
function contactKey(contactId: string) {
  return createHash("sha256").update(contactId).digest("hex");
}

// The address the read mail came from; with none named, the contact's only
// address, and never a guess among several.
function addressOfRead(addresses: string[], named: string | undefined) {
  if (named) {
    return addresses.find(
      (a) => a.toLowerCase() === named.trim().toLowerCase(),
    );
  }
  return addresses.length === 1 ? addresses[0] : undefined;
}
