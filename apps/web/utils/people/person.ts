import { getContact } from "@/utils/engine/client";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import { isMe, ownAddressesOf } from "@/utils/engine/contacts";
import type { EngineContact } from "@/utils/engine/types";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { requestLimit, requireSubject, viaPeople } from "@/utils/people/access";
import { getProjectPerson } from "@/utils/projects/access";
import { ProjectUnavailableError } from "@/utils/projects/access";

export type PersonView = {
  // The id the engine answers with: after a join it differs from the one asked.
  id: string;
  name: string | null;
  names: string[];
  addresses: string[];
  linkedin: { url: string } | null;
  // Projects exist only for a person who belongs to an organization.
  projectsTab: boolean;
  // The first suggested other person with an email address, when this one has
  // one too: a "no" is remembered by address, so without both it is not asked.
  samePerson: {
    contactId: string;
    name: string | null;
    address: string;
  } | null;
};

const MAX_SUGGESTIONS_READ = 5;
const SAME_PERSON_LIMIT_MS = 1500;

// The contact as the engine has it now, as the signed-in person. Handles of
// chats stay on the server.
export async function readContact(
  userId: string,
  contactId: string,
  signal?: AbortSignal,
) {
  const subject = await requireSubject(userId);
  const contact = await viaPeople(() =>
    getContact(subject, contactId, { signal }),
  );
  const own = await ownAddressesOf(userId);
  if (isMe(contact, own)) throw new ProjectUnavailableError();
  return { subject, contact, own };
}

export async function readPerson(
  userId: string,
  contactId: string,
): Promise<PersonView> {
  const signal = requestLimit();
  const { subject, contact, own } = await readContact(
    userId,
    contactId,
    signal,
  );
  const url = normalizeLinkedinUrl(contact.linkedin?.url);
  return {
    id: contact.id,
    name: contact.name,
    names: contact.names.filter((n) => n !== contact.name),
    addresses: contact.addresses,
    linkedin: url && url === contact.linkedin?.url ? { url } : null,
    projectsTab: Boolean(await getProjectPerson(userId)),
    samePerson: await readSamePerson(subject, contact, own, signal),
  };
}

// Never fails the page: whatever goes wrong here, there is no question. The
// others are read side by side within a limit of their own; the first match in
// the order of the suggestions wins, and one that comes too late is no question.
async function readSamePerson(
  subject: EngineClaimSubject,
  contact: EngineContact,
  own: Set<string>,
  signal: AbortSignal,
): Promise<PersonView["samePerson"]> {
  if (!contact.addresses.length) return null;
  const otherIds = (contact.suggestions ?? [])
    .filter((s) => s.kind === "same_person" && s.contacts.length === 2)
    .slice(0, MAX_SUGGESTIONS_READ)
    .flatMap((s) => s.contacts.filter((id) => id !== contact.id).slice(0, 1));
  if (!otherIds.length) return null;
  const limit = AbortSignal.any([
    signal,
    AbortSignal.timeout(SAME_PERSON_LIMIT_MS),
  ]);
  const reads = otherIds.map(async (otherId) => {
    try {
      const other = await getContact(subject, otherId, { signal: limit });
      const address = other.addresses[0];
      // An id that was joined into this person since reads as this person.
      if (isMe(other, own) || other.id === contact.id || !address) return null;
      return { contactId: other.id, name: other.name, address };
    } catch {
      return null;
    }
  });
  // All run side by side; the first suggestion that matches wins as soon as it
  // is known, without waiting for the ones after it.
  for (const read of reads) {
    const found = await read;
    if (found) return found;
  }
  return null;
}

// Every address and chat id of the person, for the engine's people filter.
export function identitiesOf(contact: EngineContact) {
  return [...contact.addresses, ...contact.handles];
}
