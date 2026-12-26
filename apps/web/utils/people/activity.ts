import { readTimeline, search } from "@/utils/engine/client";
import type { SearchResponse } from "@/utils/engine/types";
import { viaPeople } from "@/utils/people/access";
import { identitiesOf, readContact } from "@/utils/people/person";
import { copyPlacesOf } from "@/utils/people/projects";
import { type ActivityRow, activityRows } from "@/utils/people/rows";

const PAGE = 50;

type Page = { rows: ActivityRow[]; nextCursor: string | null };

// Everything with this person, newest first, as the engine orders it.
export async function readEverything(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
): Promise<Page> {
  const { subject, contact } = await readContact(userId, contactId);
  const answer = await viaPeople(() =>
    readTimeline(subject, {
      contact: contact.id,
      limit: PAGE,
      ...(cursor && { cursor }),
    }),
  );
  const rows = await activityRows({
    userId,
    emailAccountId,
    personId: subject.personId,
    items: answer.items,
    copyPlaces: () => copyPlacesOf(userId),
  });
  return { rows, nextCursor: answer.next_cursor };
}

// Emails with them, newest first; the page groups them by conversation.
export async function readEmails(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
): Promise<Page> {
  return readKind({
    userId,
    emailAccountId,
    contactId,
    cursor,
    kind: "email",
    keep: () => true,
  });
}

// Attachments they sent and drive files they own; nothing is guessed from a
// file's name.
export async function readFiles(
  userId: string,
  emailAccountId: string,
  contactId: string,
  cursor?: string,
): Promise<Page> {
  return readKind({
    userId,
    emailAccountId,
    contactId,
    cursor,
    kind: "file",
    keep: (item, identities) =>
      (item.people ?? []).some(
        (p) =>
          (p.role === "from" || p.role === "owner") &&
          [p.address, p.handle].some(
            (v) => v && identities.includes(v.toLowerCase()),
          ),
      ),
  });
}

async function readKind({
  userId,
  emailAccountId,
  contactId,
  cursor,
  kind,
  keep,
}: {
  userId: string;
  emailAccountId: string;
  contactId: string;
  cursor?: string;
  kind: "email" | "file";
  keep: (
    item: SearchResponse["items"][number],
    identities: string[],
  ) => boolean;
}): Promise<Page> {
  const { subject, contact } = await readContact(userId, contactId);
  const identities = identitiesOf(contact);
  if (!identities.length) return { rows: [], nextCursor: null };
  const lowered = identities.map((v) => v.toLowerCase());
  const result = await viaPeople(() =>
    search(subject, {
      filters: { people: [identities], kinds: [kind] },
      limit: PAGE,
      ...(cursor && { cursor }),
    }),
  );
  const rows = await activityRows({
    userId,
    emailAccountId,
    personId: subject.personId,
    items: result.items.filter((i) => keep(i, lowered)),
    copyPlaces: async () => new Map(),
  });
  return { rows, nextCursor: result.next_cursor };
}
