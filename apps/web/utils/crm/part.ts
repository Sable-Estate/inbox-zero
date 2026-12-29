import { isSalesforceConfigured } from "@/utils/crm/salesforce/api";
import { createSalesforceClient } from "@/utils/crm/salesforce/client";
import {
  type CrmClient,
  CrmBusyError,
  CrmNotLinkedError,
  CrmReconnectError,
  CrmSlowError,
  type CrmRecord,
} from "@/utils/crm/types";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("crm-part");

const MAX_ACCOUNTS = 5;
const CONTACT_ADDRESSES = 8;
const PROJECT_ADDRESSES = 24;
const BATCH = 4;
const PART_LIMIT_MS = 6000;

// Domains shared by many unrelated people; they never name a company.
const PUBLIC_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "outlook.fr",
  "hotmail.com",
  "hotmail.fr",
  "hotmail.co.uk",
  "live.com",
  "live.co.uk",
  "msn.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.fr",
  "yahoo.de",
  "yahoo.co.jp",
  "ymail.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.de",
  "gmx.net",
  "web.de",
  "mail.com",
  "mail.ru",
  "yandex.com",
  "zoho.com",
  "fastmail.com",
  "hey.com",
  "qq.com",
  "163.com",
  "comcast.net",
  "verizon.net",
  "att.net",
  "sbcglobal.net",
  "btinternet.com",
  "orange.fr",
  "free.fr",
  "libero.it",
  "wp.pl",
  "o2.pl",
  "rediffmail.com",
]);

export type CrmView = {
  match: "email" | "domain";
  person: CrmRecord | null;
  account: CrmRecord | null;
  deals: CrmRecord[];
  cases: CrmRecord[];
  ownerName: string | null;
};

export type SalesforcePart =
  // retryAfterSeconds: Salesforce paused part way, so this is what was found
  // before the pause.
  | { status: "ok"; views: CrmView[]; retryAfterSeconds?: number }
  | { status: "none" }
  | { status: "not_set_up" }
  | { status: "not_linked" }
  | { status: "reconnect" }
  | { status: "busy"; retryAfterSeconds: number }
  | { status: "slow" }
  | { status: "error" };

export function readContactPart(userId: string, addresses: string[]) {
  return readPart(userId, async (client, sink) => {
    const list = addresses.slice(0, CONTACT_ADDRESSES);
    const show = (view: CrmView) => sink.push(view);
    // An exact address match anywhere beats a same-company match.
    const found = await Promise.all(
      list.map((a) => personByAddress(client, a)),
    );
    const index = found.findIndex((person) => person !== null);
    if (index >= 0) {
      await viewOfPerson(client, found[index] as CrmRecord, show);
      return;
    }
    for (const address of list) {
      if (await viewByDomain(client, address, show)) return;
    }
  });
}

// `ownDomains` are the person's own mailbox domains; their own company is not
// a customer.
export function readProjectPart(
  userId: string,
  addresses: string[],
  ownDomains: string[] = [],
) {
  const own = new Set(ownDomains.map((d) => d.toLowerCase()));
  const list = [...new Set(addresses.map((a) => a.trim().toLowerCase()))]
    .filter((a) => !own.has(a.split("@")[1] ?? ""))
    .slice(0, PROJECT_ADDRESSES);

  return readPart(userId, async (client, sink) => {
    const seen = new Set<string>();
    for (let i = 0; i < list.length && sink.length < MAX_ACCOUNTS; i += BATCH) {
      const batch = list.slice(i, i + BATCH);
      const started: (CrmView | undefined)[] = [];
      const results = await Promise.allSettled(
        batch.map((a, at) =>
          viewForAddress(client, a, (view) => {
            started[at] = view;
          }),
        ),
      );
      // In the order of the addresses, which come most recent first. What a
      // failing address had already found is kept.
      for (const view of started) {
        const key = view?.account?.id ?? view?.person?.id;
        if (!view || !key || seen.has(key) || sink.length >= MAX_ACCOUNTS) {
          continue;
        }
        seen.add(key);
        sink.push(view);
      }
      const failed = results.find((r) => r.status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
    }
  });
}

// `sink` holds what was found so far, so a slow Salesforce part way through
// still shows what it had answered.
async function readPart(
  userId: string,
  run: (client: CrmClient, sink: CrmView[]) => Promise<void>,
): Promise<SalesforcePart> {
  if (!isSalesforceConfigured()) return { status: "not_set_up" };
  const sink: CrmView[] = [];
  try {
    await withinLimit((signal) =>
      run(createSalesforceClient(userId, signal), sink),
    );
    return sink.length ? { status: "ok", views: sink } : { status: "none" };
  } catch (error) {
    if (error instanceof CrmSlowError && sink.length) {
      return { status: "ok", views: sink };
    }
    if (error instanceof CrmBusyError && sink.length) {
      return {
        status: "ok",
        views: sink,
        retryAfterSeconds: error.retryAfterSeconds,
      };
    }
    return statusOfError(error);
  }
}

export function statusOfError(
  error: unknown,
): Exclude<SalesforcePart, { status: "ok" | "none" | "not_set_up" }> {
  if (error instanceof CrmNotLinkedError) return { status: "not_linked" };
  if (error instanceof CrmReconnectError) return { status: "reconnect" };
  if (error instanceof CrmBusyError) {
    return { status: "busy", retryAfterSeconds: error.retryAfterSeconds };
  }
  if (error instanceof CrmSlowError) return { status: "slow" };
  logger.warn("Salesforce part failed", {
    errorName: error instanceof Error ? error.name : "UnknownError",
  });
  return { status: "error" };
}

// All of one lookup shares this limit; the page itself never waits on it. Work
// still running when it passes is aborted.
export async function withinLimit<T>(
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let handle: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      controller.abort();
      reject(new CrmSlowError());
    }, PART_LIMIT_MS);
  });
  const work = run(controller.signal);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(handle);
    // The race is over; a later failure of the abandoned work is not news.
    work.catch(() => undefined);
  }
}

async function personByAddress(client: CrmClient, address: string) {
  const found = await client.findByEmail(address.trim().toLowerCase());
  return (
    found.find((r) => r.kind === "contact") ??
    found.find((r) => r.kind === "lead") ??
    null
  );
}

// A view is handed over as soon as its first record is known and filled in as
// the rest arrives, so a failure part way still leaves what was found.
async function viewForAddress(
  client: CrmClient,
  address: string,
  show: (view: CrmView) => void,
) {
  const person = await personByAddress(client, address);
  if (person) await viewOfPerson(client, person, show);
  else await viewByDomain(client, address, show);
}

async function viewOfPerson(
  client: CrmClient,
  person: CrmRecord,
  show: (view: CrmView) => void,
) {
  const view = startView("email", person, null, show);
  const accountId =
    typeof person.fields.AccountId === "string"
      ? person.fields.AccountId
      : null;
  if (accountId) {
    view.account = await client.read("account", accountId);
    setOwner(view);
  }
  await fillRelated(client, view);
}

// True when an account was found for the address's domain.
async function viewByDomain(
  client: CrmClient,
  address: string,
  show: (view: CrmView) => void,
) {
  const domain = address.trim().toLowerCase().split("@")[1];
  if (!domain || PUBLIC_MAIL_DOMAINS.has(domain)) return false;
  const [account] = await client.findAccountsByDomain(domain);
  if (!account) return false;
  await fillRelated(client, startView("domain", null, account, show));
  return true;
}

function startView(
  match: CrmView["match"],
  person: CrmRecord | null,
  account: CrmRecord | null,
  show: (view: CrmView) => void,
) {
  const view: CrmView = {
    match,
    person,
    account,
    deals: [],
    cases: [],
    ownerName: null,
  };
  setOwner(view);
  show(view);
  return view;
}

function setOwner(view: CrmView) {
  const owner = view.person?.fields.OwnerName ?? view.account?.fields.OwnerName;
  view.ownerName = typeof owner === "string" ? owner : null;
}

async function fillRelated(client: CrmClient, view: CrmView) {
  const account = view.account;
  if (!account) return;
  await Promise.all([
    client.listOpenDeals(account.id).then((deals) => {
      view.deals = deals;
    }),
    client.listOpenCases(account.id).then((cases) => {
      view.cases = cases;
    }),
  ]);
}
