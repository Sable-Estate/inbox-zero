import { getContact } from "@/utils/engine/client";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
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
  if (contact.me) throw new ProjectUnavailableError();
  return { subject, contact };
}

export async function readPerson(
  userId: string,
  contactId: string,
): Promise<PersonView> {
  const signal = requestLimit();
  const { subject, contact } = await readContact(userId, contactId, signal);
  const url = normalizeLinkedinUrl(contact.linkedin?.url);
  return {
    id: contact.id,
    name: contact.name,
    names: contact.names.filter((n) => n !== contact.name),
    addresses: contact.addresses,
    linkedin: url && url === contact.linkedin?.url ? { url } : null,
    projectsTab: Boolean(await getProjectPerson(userId)),
    samePerson: await readSamePerson(subject, contact, signal),
  };
}

// Never fails the page: whatever goes wrong here, there is no question.
async function readSamePerson(
  subject: EngineClaimSubject,
  contact: EngineContact,
  signal: AbortSignal,
): Promise<PersonView["samePerson"]> {
  if (!contact.addresses.length) return null;
  try {
    for (const suggestion of (contact.suggestions ?? [])
      .filter((s) => s.kind === "same_person")
      .slice(0, MAX_SUGGESTIONS_READ)) {
      const otherId = suggestion.contacts.find((id) => id !== contact.id);
      if (!otherId || suggestion.contacts.length !== 2) continue;
      const other = await getContact(subject, otherId, { signal });
      const address = other.addresses[0];
      if (other.me || !address) continue;
      return { contactId: other.id, name: other.name, address };
    }
  } catch {
    return null;
  }
  return null;
}

// Every address and chat id of the person, for the engine's people filter.
export function identitiesOf(contact: EngineContact) {
  return [...contact.addresses, ...contact.handles];
}
