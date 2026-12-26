import {
  type GraphRequest,
  RetryHandlerOptions,
} from "@microsoft/microsoft-graph-client";
import {
  LocalMailSyncPausedError,
  withLocalMailSyncBudget,
} from "@/utils/email/local-mail-sync-budget";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import {
  BookReadError,
  type BookPage,
  type BookRef,
  type BookSource,
} from "@/utils/engine/address-books/types";
import type { AddressBookEntry } from "@/utils/engine/types";
import type { OutlookClient } from "@/utils/outlook/client-types";
import { isOutlookAccessDeniedError } from "@/utils/error";
import { extractErrorInfo } from "@/utils/outlook/retry";
import { getRetryAfterHeaderFromError } from "@/utils/retry/get-retry-after-header";
import { getRetryAfterDelayMs } from "@/utils/retry/provider-retry";
import { canonicalizeEmailAddress } from "@/utils/email";

const SELECT = "displayName,emailAddresses,businessHomePage";
const PAGE = 500;
const MAX_FOLDERS = 200;
const MAX_DEPTH = 5;
const PREFIX = "folder:";

type GraphContact = {
  id?: string;
  displayName?: string | null;
  emailAddresses?: { address?: string | null }[] | null;
  businessHomePage?: string | null;
  "@removed"?: unknown;
};
type GraphList<T> = {
  value?: T[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
};

export function microsoftBookSource({
  client,
  emailAccountId,
  grantedScope,
}: {
  client: OutlookClient;
  emailAccountId: string;
  grantedScope: string | null;
}): BookSource {
  // A mailbox whose grant was never recorded is tried; Graph then says.
  const granted = grantedScope?.trim()
    ? grantedScope
        .toLowerCase()
        .split(/[,\s]+/)
        .includes("contacts.read")
    : true;
  const get = <T>(request: (signal: AbortSignal) => Promise<T>) =>
    guarded(() =>
      withLocalMailSyncBudget(
        {
          emailAccountId,
          provider: "microsoft",
          priority: "backfill",
          cost: 1,
        },
        request,
      ),
    );
  const api = (path: string, signal: AbortSignal, prefer?: string) => {
    let request = client.getClient().api(path);
    if (prefer) request = request.header("Prefer", prefer);
    return request
      .options({ signal })
      .middlewareOptions([new RetryHandlerOptions(0, 0)]);
  };

  return {
    grantKey: (kind) => `${kind}:${grantedScope ?? ""}`,

    async discover(known) {
      if (!granted) return { books: [], denied: ["saved"] };
      try {
        return await discoverFolders();
      } catch (error) {
        if (error instanceof BookReadError && error.failure.kind === "denied")
          return { books: [], denied: ["saved"] };
        throw error;
      }

      async function folderExists(id: string) {
        try {
          await get((signal) =>
            api(`/me/contactFolders/${encodeURIComponent(id)}`, signal)
              .select("id")
              .get(),
          );
          return true;
        } catch (error) {
          if (error instanceof BookReadError && error.failure.kind === "gone")
            return false;
          throw error;
        }
      }

      async function discoverFolders() {
        const ids = new Set<string>();
        // The default folder is the parent of any contact in it.
        const first = await get<GraphList<{ parentFolderId?: string }>>(
          (signal) =>
            api("/me/contacts", signal).select("parentFolderId").top(1).get(),
        );
        const parent = first.value?.[0]?.parentFolderId;
        if (parent) ids.add(parent);
        const state = { complete: true };
        await listFolders(null, 0, ids, get, api, state);
        // A folder known from before that the lists did not show (an empty
        // default folder gives no id): kept only if it still exists.
        for (const b of known) {
          const id = b.book.slice(PREFIX.length);
          if (!b.book.startsWith(PREFIX) || ids.has(id)) continue;
          if (await folderExists(id)) ids.add(id);
        }
        return {
          books: [...ids].map((id) => ({
            book: `${PREFIX}${id}`,
            kind: "saved" as const,
          })),
          denied: [] as "saved"[],
          complete: state.complete,
        };
      }
    },

    async readPage({ book, mode, syncToken, cursor }) {
      const folder = book.book.slice(PREFIX.length);
      const path = `/me/contactFolders/${encodeURIComponent(folder)}/contacts/delta`;
      const link = cursor ?? (mode === "changes" ? syncToken : null);
      if (link && !isAllowedDeltaLink(link, folder)) {
        // A stored token we would not follow is no use: start again.
        if (!cursor) throw new BookReadError({ kind: "expired_token" });
        throw new Error("Unexpected address book link");
      }
      const prefer = `IdType="ImmutableId", odata.maxpagesize=${PAGE}`;
      const page: GraphList<GraphContact> = await get<GraphList<GraphContact>>(
        (signal) =>
          link
            ? api(link, signal, prefer).get()
            : api(path, signal, prefer).select(SELECT).get(),
      );
      const next = page["@odata.nextLink"] ?? null;
      const delta = page["@odata.deltaLink"] ?? null;
      // Not a folder that is gone: this run is at fault, and it is tried again.
      if (
        (next && !isAllowedDeltaLink(next, folder)) ||
        (delta && !isAllowedDeltaLink(delta, folder))
      )
        throw new Error("Unexpected address book link");
      return {
        ...mapContacts(page.value ?? [], mode),
        nextCursor: next,
        token: next ? null : delta,
      } satisfies BookPage;
    },
  };
}

async function listFolders(
  parent: string | null,
  depth: number,
  ids: Set<string>,
  get: <T>(r: (s: AbortSignal) => Promise<T>) => Promise<T>,
  api: (path: string, signal: AbortSignal) => GraphRequest,
  state: { complete: boolean },
): Promise<void> {
  if (depth >= MAX_DEPTH) {
    state.complete = false;
    return;
  }
  const base = parent
    ? `/me/contactFolders/${encodeURIComponent(parent)}/childFolders`
    : "/me/contactFolders";
  let link: string | null = null;
  for (let i = 0; i < 20; i++) {
    const current: string | null = link;
    const page: GraphList<{ id?: string }> = await get<
      GraphList<{ id?: string }>
    >((signal) =>
      (current
        ? api(current, signal)
        : api(base, signal).select("id").top(100)
      ).get(),
    );
    for (const folder of page.value ?? []) {
      if (!folder.id || ids.has(folder.id)) continue;
      if (ids.size >= MAX_FOLDERS) {
        state.complete = false;
        continue;
      }
      ids.add(folder.id);
      await listFolders(folder.id, depth + 1, ids, get, api, state);
    }
    link = page["@odata.nextLink"] ?? null;
    if (!link) return;
    if (!isAllowedFolderLink(link)) {
      state.complete = false;
      return;
    }
  }
  // Pages were left over.
  state.complete = false;
}

function mapContacts(list: GraphContact[], mode: "full" | "changes") {
  const entries: AddressBookEntry[] = [];
  const removed: string[] = [];
  for (const contact of list) {
    if (!contact.id) continue;
    if (contact["@removed"]) {
      if (mode === "changes") removed.push(contact.id);
      continue;
    }
    const seen = new Set<string>();
    const addresses: string[] = [];
    for (const email of contact.emailAddresses ?? []) {
      const value = email.address?.trim();
      if (!value?.includes("@")) continue;
      const key = canonicalizeEmailAddress(value);
      if (seen.has(key)) continue;
      seen.add(key);
      addresses.push(value);
    }
    if (addresses.length === 0) {
      if (mode === "changes") removed.push(contact.id);
      continue;
    }
    const entry: AddressBookEntry = { entry_id: contact.id, addresses };
    const name = contact.displayName?.trim();
    if (name) entry.name = name;
    const linkedin = normalizeLinkedinUrl(contact.businessHomePage);
    if (linkedin) entry.linkedin = linkedin;
    entries.push(entry);
  }
  return { entries, removed };
}

// Links are followed to the contacts delta of this folder on Graph only.
export function isAllowedDeltaLink(link: string, folderId: string) {
  try {
    const url = new URL(link);
    const path =
      /^\/v1\.0\/me\/contactfolders\/([^/]+)\/contacts\/delta$/i.exec(
        url.pathname,
      );
    // Graph writes an id with = in it either way.
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "graph.microsoft.com" &&
      !url.port &&
      !url.username &&
      !url.password &&
      path !== null &&
      decodeURIComponent(path[1] as string) === folderId
    );
  } catch {
    return false;
  }
}

function isAllowedFolderLink(link: string) {
  try {
    const url = new URL(link);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "graph.microsoft.com" &&
      !url.port &&
      /^\/v1\.0\/me\/contactfolders(\/[^/]+\/childfolders)?$/i.test(
        url.pathname,
      )
    );
  } catch {
    return false;
  }
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw classifyGraphBookError(error);
  }
}

export function classifyGraphBookError(error: unknown) {
  // A pause of the local budget carries its own wait.
  if (error instanceof BookReadError) return error;
  if (error instanceof LocalMailSyncPausedError) return error;
  const status = extractErrorInfo(error).status;
  if (status === 410) return new BookReadError({ kind: "expired_token" });
  if (status === 404) return new BookReadError({ kind: "gone" });
  // A mailbox that cannot be read is no permission taken back: only the
  // refusals that say access is denied are.
  if (status === 403 && isOutlookAccessDeniedError(error))
    return new BookReadError({ kind: "denied" });
  if (status === 429 || (status !== undefined && status >= 500))
    return new BookReadError({
      kind: "limit",
      waitMs: getRetryAfterDelayMs(getRetryAfterHeaderFromError(error)) ?? null,
    });
  return error;
}

export type { BookRef };
