import type { people_v1 } from "@googleapis/people";
import { canonicalizeEmailAddress } from "@/utils/email";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import {
  BookReadError,
  type BookPage,
  type BookSource,
} from "@/utils/engine/address-books/types";
import { getGoogleContactsGrant } from "@/utils/gmail/scopes";
import { extractErrorInfo } from "@/utils/gmail/retry";
import { getRetryAfterHeaderFromError } from "@/utils/retry/get-retry-after-header";
import { getRetryAfterDelayMs } from "@/utils/retry/provider-retry";
import type { AddressBookEntry } from "@/utils/engine/types";

const PAGE_SIZE = 1000;

export function googleBookSource({
  people,
  grantedScope,
  grantSecret = "",
  otherEnabled,
}: {
  people: people_v1.People;
  grantedScope: string | null;
  // Changes when the person links again: Google gives a new refresh token.
  grantSecret?: string;
  otherEnabled: boolean;
}): BookSource {
  // A mailbox whose grant was never recorded is tried; Google then says.
  const grant = grantedScope?.trim()
    ? getGoogleContactsGrant(grantedScope)
    : { saved: true, other: true };
  return {
    async discover() {
      const books: { book: string; kind: "saved" | "other" }[] = [];
      const denied: ("saved" | "other")[] = [];
      if (grant.saved) books.push({ book: "saved", kind: "saved" });
      else denied.push("saved");
      if (grant.other && otherEnabled)
        books.push({ book: "other", kind: "other" });
      else denied.push("other");
      return { books, denied };
    },
    // Changes when the person links again with another choice.
    // The setting for other contacts is part of it: switched on again, the
    // book comes back.
    grantKey: (kind) =>
      `${kind}:${grantedScope ?? ""}:${grantSecret}${kind === "other" ? `:${otherEnabled}` : ""}`,

    async readPage({ book, mode, syncToken, cursor }) {
      try {
        const common = {
          pageSize: PAGE_SIZE,
          pageToken: cursor ?? undefined,
          requestSyncToken: true,
          syncToken: mode === "changes" ? (syncToken ?? undefined) : undefined,
        };
        const result =
          book.kind === "saved"
            ? await people.people.connections
                .list({
                  ...common,
                  resourceName: "people/me",
                  personFields: "names,emailAddresses,urls,metadata",
                })
                .then(({ data }) => ({
                  list: data.connections,
                  nextPageToken: data.nextPageToken,
                  nextSyncToken: data.nextSyncToken,
                }))
            : await people.otherContacts
                .list({
                  ...common,
                  readMask: "names,emailAddresses,metadata",
                })
                .then(({ data }) => ({
                  list: data.otherContacts,
                  nextPageToken: data.nextPageToken,
                  nextSyncToken: data.nextSyncToken,
                }));
        return {
          ...mapPeople(result.list ?? [], mode),
          nextCursor: result.nextPageToken ?? null,
          token: result.nextPageToken ? null : (result.nextSyncToken ?? null),
        } satisfies BookPage;
      } catch (error) {
        throw classifyGoogleBookError(error);
      }
    },
  };
}

function mapPeople(list: people_v1.Schema$Person[], mode: "full" | "changes") {
  const entries: AddressBookEntry[] = [];
  const removed: string[] = [];
  for (const person of list) {
    const id = person.resourceName;
    if (!id) continue;
    const seen = new Set<string>();
    const addresses: string[] = [];
    for (const email of person.emailAddresses ?? []) {
      const value = email.value?.trim();
      if (!value?.includes("@")) continue;
      const key = canonicalizeEmailAddress(value);
      if (seen.has(key)) continue;
      seen.add(key);
      addresses.push(value);
    }
    if (person.metadata?.deleted || addresses.length === 0) {
      // A person without an address is not a contact; in a full run nothing
      // needs saying because the list is the whole book.
      if (mode === "changes") removed.push(id);
      continue;
    }
    const entry: AddressBookEntry = { entry_id: id, addresses };
    const name = person.names?.[0]?.displayName?.trim();
    if (name) entry.name = name;
    for (const url of person.urls ?? []) {
      const linkedin = normalizeLinkedinUrl(url.value);
      if (linkedin) {
        entry.linkedin = linkedin;
        break;
      }
    }
    entries.push(entry);
  }
  return { entries, removed };
}

// The reason EXPIRED_SYNC_TOKEN is looked for first: it comes as a 400 that
// would otherwise be taken for a fault of the request.
export function classifyGoogleBookError(error: unknown) {
  if (error instanceof BookReadError) return error;
  if (mentions(error, "EXPIRED_SYNC_TOKEN"))
    return new BookReadError({ kind: "expired_token" });
  if (isPeopleServiceNotEnabled(error))
    return new BookReadError({ kind: "service_off" });
  const info = extractErrorInfo(error);
  const limited =
    info.status === 429 ||
    (info.status === 403 &&
      ["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"].includes(
        info.reason ?? "",
      )) ||
    (info.status !== undefined && info.status >= 500);
  if (limited) {
    return new BookReadError({
      kind: "limit",
      waitMs: getRetryAfterDelayMs(getRetryAfterHeaderFromError(error)) ?? null,
    });
  }
  // Only a refusal that says so is a permission taken back: any other 403
  // is tried again, because a book is emptied on this.
  if (
    info.reason === "insufficientPermissions" ||
    info.googleErrorStatus === "PERMISSION_DENIED"
  )
    return new BookReadError({ kind: "denied" });
  return error;
}

// "Service not enabled" is a setting of the project at Google, not a
// permission of the person.
export function isPeopleServiceNotEnabled(error: unknown) {
  const info = extractErrorInfo(error);
  return (
    info.reason === "accessNotConfigured" ||
    mentions(error, "SERVICE_DISABLED") ||
    /has not been used in project|is disabled|service not enabled/i.test(
      `${info.errorMessage} ${info.googleErrorMessage ?? ""}`,
    )
  );
}

function mentions(error: unknown, word: string) {
  try {
    const record = error as { response?: { data?: unknown }; message?: string };
    return (
      String(record?.message ?? "").includes(word) ||
      JSON.stringify(record?.response?.data ?? "").includes(word) ||
      JSON.stringify((error as { errors?: unknown })?.errors ?? "").includes(
        word,
      )
    );
  } catch {
    return false;
  }
}
