import { EngineHttpError, listAddressBooks } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";

const KEPT_MS = 5 * 60 * 1000;
const answers = new Map<
  string,
  { at: number; supported: boolean; definitive: boolean }
>();

// Whether this engine has the address-book routes. Only a plain 200 counts as
// yes, and only "not found" as a sure no: any other answer (a 5xx, a timeout,
// no answer) leaves what was last known, and is not a no. Without a yes,
// neither address books nor the Bcc of sent mail are sent.
export async function addressBookSupport(
  subject: EngineClaimSubject,
  now = Date.now(),
): Promise<{ supported: boolean; definitive: boolean }> {
  const known = answers.get(subject.personId);
  if (known?.definitive && now - known.at < KEPT_MS) return known;
  try {
    await listAddressBooks(subject);
    return remember(subject, now, true, true);
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
    if (error.status === 404) return remember(subject, now, false, true);
    // Not known now: what was known before still holds, else no.
    return known
      ? { supported: known.supported, definitive: false }
      : { supported: false, definitive: false };
  }
}

export async function addressBooksSupported(
  subject: EngineClaimSubject,
  now = Date.now(),
) {
  return (await addressBookSupport(subject, now)).supported;
}

// An engine that answered 400 to the batch with the contact fields does not
// know them; it is not asked again for a while.
const refusals = new Map<string, number>();

// The engine's answer to a field it does not know.
export const UNKNOWN_FIELD_CODES = new Set(["invalid_ingest", "unknown_field"]);

export function contactFieldsRefusedRecently(personId: string, now: number) {
  const at = refusals.get(personId);
  return at !== undefined && now - at < KEPT_MS;
}

export function rememberContactFieldsRefused(personId: string, now: number) {
  refusals.set(personId, now);
}

export function forgetAddressBookSupport() {
  answers.clear();
  refusals.clear();
}

function remember(
  subject: EngineClaimSubject,
  at: number,
  supported: boolean,
  definitive: boolean,
) {
  const answer = { at, supported, definitive };
  answers.set(subject.personId, answer);
  return answer;
}
