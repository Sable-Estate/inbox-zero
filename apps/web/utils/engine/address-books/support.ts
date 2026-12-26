import { EngineHttpError, listAddressBooks } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";

const KEPT_MS = 5 * 60 * 1000;
const answers = new Map<string, { at: number; supported: boolean }>();

// Whether this engine has the address-book routes. Only a plain 200 counts:
// without it, neither address books nor the Bcc of sent mail are sent.
export async function addressBooksSupported(
  subject: EngineClaimSubject,
  now = Date.now(),
) {
  const known = answers.get(subject.personId);
  if (known && now - known.at < KEPT_MS) return known.supported;
  let supported = false;
  try {
    await listAddressBooks(subject);
    supported = true;
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
  }
  answers.set(subject.personId, { at: now, supported });
  return supported;
}

export function forgetAddressBookSupport() {
  answers.clear();
}
