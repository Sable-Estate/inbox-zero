import { getContact } from "@/utils/engine/client";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import type { EngineContact } from "@/utils/engine/types";
import { requireSubject, viaPeople } from "@/utils/people/access";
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
};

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
  const { contact } = await readContact(userId, contactId);
  const url = normalizeLinkedinUrl(contact.linkedin?.url);
  return {
    id: contact.id,
    name: contact.name,
    names: contact.names.filter((n) => n !== contact.name),
    addresses: contact.addresses,
    linkedin: url && url === contact.linkedin?.url ? { url } : null,
    projectsTab: Boolean(await getProjectPerson(userId)),
  };
}

// Every address and chat id of the person, for the engine's people filter.
export function identitiesOf(contact: EngineContact) {
  return [...contact.addresses, ...contact.handles];
}
