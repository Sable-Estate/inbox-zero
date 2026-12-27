import { EngineHttpError, listAddressBooks } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("engine-address-books");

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
const UNKNOWN_FIELD_CODES = new Set(["invalid_ingest", "unknown_field"]);
const CONTACT_FIELDS = new Set(["bulk", "own_addresses"]);
const unnamedLogged = new Set<string>();

// Whether a 400 says the engine does not know the contact fields. When the
// answer names the refused property, only `bulk` or `own_addresses` counts.
// When it names none, the code decides, or any code does if `byCode` is set (a
// batch of mail that may carry the fields goes without them once), and the code
// is logged once.
export function refusesContactFields(
  error: EngineHttpError,
  { byCode }: { byCode: boolean },
) {
  if (error.field !== undefined) return CONTACT_FIELDS.has(error.field);
  const refused = byCode || UNKNOWN_FIELD_CODES.has(error.code);
  if (refused && !unnamedLogged.has(error.code)) {
    unnamedLogged.add(error.code);
    logger.warn("Engine refused the contact fields without naming one", {
      code: error.code,
    });
  }
  return refused;
}

// The list of own addresses the engine refused for a mailbox, until it changes.
const refusedLists = new Map<string, string>();

export function contactFieldsRefusedRecently(personId: string, now: number) {
  const at = refusals.get(personId);
  return at !== undefined && now - at < KEPT_MS;
}

export function rememberContactFieldsRefused(personId: string, now: number) {
  refusals.set(personId, now);
}

export function ownAddressesRefusedBefore(connectionId: string, list: string) {
  return refusedLists.get(connectionId) === list;
}

export function rememberOwnAddressesRefused(
  connectionId: string,
  list: string,
) {
  refusedLists.set(connectionId, list);
}

export function forgetAddressBookSupport() {
  refusedLists.clear();
  answers.clear();
  refusals.clear();
  unnamedLogged.clear();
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
