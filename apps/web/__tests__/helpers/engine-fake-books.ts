// The address-book and contact-link routes of the engine stand-in. It refuses
// unknown, missing and wrong fields like the real one.
import { createHash } from "node:crypto";

const LINKEDIN = /^https:\/\/www\.linkedin\.com\/in\/[a-z0-9%_.~-]{1,200}$/;
const PAGE_KEYS = new Set([
  "connection_id",
  "epoch",
  "book",
  "kind",
  "mode",
  "run_id",
  "after",
  "page",
  "final",
  "entries",
  "removed",
]);
const ENTRY_KEYS = new Set(["entry_id", "name", "addresses", "linkedin"]);

type Entry = {
  entry_id: string;
  name?: string;
  addresses: string[];
  linkedin?: string;
};
type Run = {
  mode: string;
  nextPage: number;
  answers: Map<number, { hash: string; body: unknown }>;
  named: Set<string>;
  complete: boolean;
};
export type FakeBook = {
  kind: string;
  entries: Map<string, Entry>;
  lastRun: string | null;
  needsFull: boolean;
  latestRun: string | null;
  runs: Map<string, Run>;
};

export type BookReply = { status: number; body: unknown };

export class FakeBooks {
  // key: connection|book
  books = new Map<string, FakeBook>();
  // 404 for both routes, like an engine that has none.
  absent = false;
  // Answer complete:false to the final page.
  holdComplete = false;
  // 409 live_only for every page.
  liveOnly = false;
  links: {
    connection_id: string;
    item_id: string;
    address: string;
    linkedin: string;
  }[] = [];

  key(connectionId: string, book: string) {
    return `${connectionId}|${book}`;
  }

  entriesOf(connectionId: string, book: string) {
    return [
      ...(this.books.get(this.key(connectionId, book))?.entries.values() ?? []),
    ];
  }

  page(
    body: any,
    person: string,
    connection:
      | { personId: string; epoch: string; hidden: boolean }
      | undefined,
  ): BookReply {
    if (this.absent) return fail(404, "not_found");
    if (!body || typeof body !== "object") return fail(400, "invalid_request");
    for (const k of Object.keys(body))
      if (!PAGE_KEYS.has(k)) return fail(400, "invalid_request");
    for (const k of PAGE_KEYS)
      if (k !== "after" && !(k in body)) return fail(400, "invalid_request");
    if (
      typeof body.connection_id !== "string" ||
      typeof body.epoch !== "string" ||
      typeof body.book !== "string" ||
      !body.book ||
      !["saved", "other"].includes(body.kind) ||
      !["full", "changes"].includes(body.mode) ||
      typeof body.run_id !== "string" ||
      !body.run_id ||
      !Number.isInteger(body.page) ||
      body.page < 0 ||
      typeof body.final !== "boolean" ||
      !Array.isArray(body.entries) ||
      !Array.isArray(body.removed) ||
      ("after" in body && typeof body.after !== "string")
    )
      return fail(400, "invalid_request");
    if (body.entries.length + body.removed.length > 1000)
      return fail(400, "too_many");
    for (const e of body.entries) {
      if (!e || typeof e !== "object") return fail(400, "invalid_request");
      for (const k of Object.keys(e))
        if (!ENTRY_KEYS.has(k)) return fail(400, "invalid_request");
      if (
        typeof e.entry_id !== "string" ||
        !e.entry_id ||
        ("name" in e && typeof e.name !== "string") ||
        !Array.isArray(e.addresses) ||
        e.addresses.length === 0 ||
        e.addresses.some(
          (a: unknown) => typeof a !== "string" || !a.includes("@"),
        ) ||
        ("linkedin" in e &&
          (typeof e.linkedin !== "string" || !LINKEDIN.test(e.linkedin)))
      )
        return fail(400, "invalid_request");
    }
    if (body.removed.some((r: unknown) => typeof r !== "string"))
      return fail(400, "invalid_request");
    if (body.mode === "full" && (body.removed.length > 0 || "after" in body))
      return fail(400, "invalid_request");
    if (body.mode === "changes" && !("after" in body))
      return fail(400, "invalid_request");

    if (!connection) return fail(403, "connection_forbidden");
    if (connection.personId !== person) return fail(403, "person_forbidden");
    if (connection.hidden || connection.epoch !== body.epoch)
      return fail(409, "connection_unavailable");
    if (this.liveOnly) return fail(409, "live_only");

    const key = this.key(body.connection_id, body.book);
    let book = this.books.get(key);
    if (!book) {
      book = {
        kind: body.kind,
        entries: new Map(),
        lastRun: null,
        needsFull: false,
        latestRun: null,
        runs: new Map(),
      };
      this.books.set(key, book);
    }
    const hash = createHash("sha256")
      .update(
        JSON.stringify([
          body.entries,
          body.removed,
          body.final,
          body.mode,
          body.after ?? null,
        ]),
      )
      .digest("hex");

    let run = book.runs.get(body.run_id);
    if (run) {
      const answered = run.answers.get(body.page);
      if (answered) {
        if (answered.hash !== hash) return fail(409, "page_reused");
        return { status: 200, body: answered.body };
      }
      if (book.latestRun !== body.run_id) return fail(409, "book_restart");
      if (body.page !== run.nextPage) return fail(409, "page_out_of_order");
    } else {
      if (body.page !== 0) return fail(409, "page_out_of_order");
      if (
        body.mode === "changes" &&
        (book.needsFull || body.after !== book.lastRun)
      )
        return fail(409, "book_restart");
      run = {
        mode: body.mode,
        nextPage: 0,
        answers: new Map(),
        named: new Set(),
        complete: false,
      };
      book.runs.set(body.run_id, run);
      book.latestRun = body.run_id;
    }
    if (run.mode !== body.mode) return fail(409, "page_reused");

    for (const e of body.entries as Entry[]) {
      book.entries.set(e.entry_id, e);
      run.named.add(e.entry_id);
    }
    for (const id of body.removed as string[]) book.entries.delete(id);
    let complete = false;
    if (body.final) {
      if (body.mode === "full") {
        for (const id of [...book.entries.keys()])
          if (!run.named.has(id)) book.entries.delete(id);
        book.needsFull = false;
      }
      if (!this.holdComplete) {
        complete = true;
        book.lastRun = body.run_id;
        run.complete = true;
      }
    }
    run.nextPage = body.page + 1;
    const answer = {
      run_id: body.run_id,
      page: body.page,
      complete,
      entry_count: book.entries.size,
    };
    run.answers.set(body.page, { hash, body: answer });
    return { status: 200, body: answer };
  }

  list(
    person: string,
    connections: Map<string, { personId: string; hidden: boolean }>,
  ): BookReply {
    if (this.absent) return fail(404, "not_found");
    const books = [];
    for (const [key, b] of this.books) {
      const [connection_id, ...rest] = key.split("|");
      const c = connections.get(connection_id);
      if (!c || c.personId !== person || c.hidden) continue;
      books.push({
        connection_id,
        book: rest.join("|"),
        kind: b.kind,
        last_run: b.lastRun,
        needs_full: b.needsFull,
        entry_count: b.entries.size,
      });
    }
    return { status: 200, body: { books } };
  }

  contactLinks(
    body: any,
    person: string,
    connections: Map<string, { personId: string; hidden: boolean }>,
  ): BookReply {
    if (this.absent) return fail(404, "not_found");
    if (
      !body ||
      Object.keys(body).some((k) => k !== "links") ||
      !Array.isArray(body.links) ||
      body.links.length > 1000
    )
      return fail(400, "invalid_request");
    let saved = 0;
    let skipped = 0;
    for (const l of body.links) {
      const keys = Object.keys(l ?? {})
        .sort()
        .join();
      if (
        keys !== "address,connection_id,item_id,linkedin" ||
        ["address", "connection_id", "item_id"].some(
          (k) => typeof l[k] !== "string" || !l[k],
        ) ||
        !LINKEDIN.test(l.linkedin)
      )
        return fail(400, "invalid_request");
      const c = connections.get(l.connection_id);
      if (!c || c.personId !== person || c.hidden) {
        skipped++;
        continue;
      }
      this.links.push(l);
      saved++;
    }
    return { status: 200, body: { saved, skipped } };
  }
}

function fail(status: number, code: string): BookReply {
  return { status, body: { error: { code, message: "made up" } } };
}

export type FakeContact = {
  id: string;
  name: string | null;
  names: string[];
  addresses: string[];
  handles: string[];
  item_count: number;
  newest_date: string | null;
  automatic: boolean;
  me: boolean;
  saved: boolean;
  written_to: boolean;
  linkedin: { url: string; from: string } | null;
  suggestions: unknown[];
  refused?: string[];
};

// Two contacts the engine suggests are one person; the address lists come in
// the other order than `contacts`, as the engine gives them.
type SamePair = { person: string; a: string; b: string };

// Contacts, the timeline and the LinkedIn decisions of the engine stand-in.
export class FakeContacts {
  // person id -> contacts
  contacts = new Map<string, FakeContact[]>();
  // contact id -> mails of the person, newest first
  timeline = new Map<
    string,
    {
      connection_id: string;
      item_id: string;
      direction: string;
      shared?: boolean;
      sent_at?: string;
      address?: string;
    }[]
  >();
  decisions: { id: string; person: string; body: any; undone: boolean }[] = [];
  samePairs: SamePair[] = [];
  // person|address|address (sorted): a "no" on two people is kept by address.
  private readonly refusedPairs = new Set<string>();
  private readonly joinedFrom = new Map<
    string,
    {
      kept: FakeContact;
      keptAddresses: string[];
      keptNames: string[];
      gone: FakeContact;
    }
  >();
  // contact id -> id of the newest decision made about it: an undo is only
  // right while its decision is that one.
  private readonly newest = new Map<string, string>();
  private readonly before = new Map<
    string,
    { refused: string[]; linkedin: FakeContact["linkedin"] }
  >();

  list(body: any, person: string): BookReply {
    if (!body || typeof body !== "object") return fail(400, "invalid_json");
    if (body.linkedin !== undefined && body.linkedin !== "none")
      return fail(400, "invalid_request");
    if (body.written_to !== undefined && body.written_to !== true)
      return fail(400, "invalid_request");
    const words = String(body.words ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const address =
      body.address === undefined ? null : String(body.address).toLowerCase();
    const limit = body.limit ?? 50;
    const start = body.cursor === undefined ? 0 : Number(body.cursor);
    if (!Number.isInteger(start) || start < 0)
      return fail(400, "invalid_request");
    const found = (this.contacts.get(person) ?? [])
      .filter(
        (c) =>
          address === null ||
          c.addresses.some((a) => a.toLowerCase() === address),
      )
      .filter((c) => {
        const text = [c.name ?? "", ...c.names, ...c.addresses]
          .join(" ")
          .toLowerCase();
        return words.every((w) => text.includes(w));
      })
      .filter((c) => !body.written_to || c.written_to)
      .filter((c) => body.linkedin !== "none" || c.linkedin === null)
      .sort(
        (a, b) =>
          Number(b.item_count > 0) - Number(a.item_count > 0) ||
          (b.newest_date ?? "").localeCompare(a.newest_date ?? ""),
      );
    const page = found
      .slice(start, start + limit)
      .map(({ refused: _refused, ...c }) => c);
    const next_cursor =
      start + limit < found.length ? String(start + limit) : null;
    return { status: 200, body: { contacts: page, next_cursor } };
  }

  // An old id of a contact joined into another still finds it.
  joined = new Map<string, string>();
  // contact id -> open items, as the engine gives them
  openItemsOf = new Map<string, Record<string, unknown>[]>();

  private find(person: string, id: string) {
    const real = this.joined.get(id) ?? id;
    return (this.contacts.get(person) ?? []).find((c) => c.id === real);
  }

  get(id: string, person: string): BookReply {
    const contact = this.find(person, id);
    if (!contact) return fail(404, "not_found");
    const { refused: _refused, ...rest } = contact;
    return {
      status: 200,
      body: { ...rest, suggestions: this.suggestionsFor(contact, person) },
    };
  }

  private suggestionsFor(contact: FakeContact, person: string) {
    const all = this.contacts.get(person) ?? [];
    return this.samePairs
      .filter((p) => p.person === person && [p.a, p.b].includes(contact.id))
      .flatMap((p) => {
        const other = all.find(
          (c) => c.id === (p.a === contact.id ? p.b : p.a),
        );
        if (!other || other.id === contact.id) return [];
        if (this.refusedPairs.has(pairKey(person, contact, other))) return [];
        return [
          {
            kind: "same_person" as const,
            contacts: [contact.id, other.id],
            name: other.name,
            addresses: [
              ...other.addresses.slice(0, 1),
              ...contact.addresses.slice(0, 1),
            ],
          },
        ];
      });
  }

  private decideSamePerson(body: any, person: string): BookReply {
    if (
      Object.keys(body).sort().join() !== "action,contacts,kind" ||
      !["accept", "refuse"].includes(body.action) ||
      !Array.isArray(body.contacts) ||
      body.contacts.length !== 2 ||
      body.contacts.some((c: unknown) => typeof c !== "string") ||
      body.contacts[0] === body.contacts[1]
    )
      return fail(400, "invalid_request");
    const first = this.find(person, body.contacts[0]);
    const second = this.find(person, body.contacts[1]);
    if (!first || !second) return fail(404, "not_found");
    if (first.id === second.id) return fail(400, "invalid_request");
    const id = `same-decision-${this.decisions.length + 1}`;
    this.decisions.push({ id, person, body, undone: false });
    this.newest.set(`${person}|${first.id}`, id);
    this.newest.set(`${person}|${second.id}`, id);
    if (body.action === "refuse") {
      this.refusedPairs.add(pairKey(person, first, second));
      return { status: 200, body: { decision: { id } } };
    }
    this.joinedFrom.set(id, {
      kept: first,
      keptAddresses: [...first.addresses],
      keptNames: [...first.names],
      gone: second,
    });
    first.addresses = [...first.addresses, ...second.addresses];
    first.names = [...new Set([...first.names, ...second.names])];
    first.item_count += second.item_count;
    first.name ??= second.name;
    const list = this.contacts.get(person) ?? [];
    this.contacts.set(
      person,
      list.filter((c) => c.id !== second.id),
    );
    this.joined.set(second.id, first.id);
    return { status: 200, body: { decision: { id } } };
  }

  private undoSamePerson(
    id: string,
    person: string,
    decision: { body: any },
  ): BookReply {
    const [x, y] = decision.body.contacts as string[];
    const joined = this.joinedFrom.get(id);
    if (
      this.newest.get(`${person}|${joined?.kept.id ?? x}`) !== id ||
      this.newest.get(`${person}|${joined?.gone.id ?? y}`) !== id
    )
      return fail(409, "undo_outdated");
    if (decision.body.action === "refuse") {
      const first = this.find(person, x);
      const second = this.find(person, y);
      if (first && second)
        this.refusedPairs.delete(pairKey(person, first, second));
      return { status: 200, body: { undone: true } };
    }
    if (!joined) return fail(404, "not_found");
    joined.kept.addresses = joined.keptAddresses;
    joined.kept.names = joined.keptNames;
    joined.kept.item_count -= joined.gone.item_count;
    this.contacts.set(person, [
      ...(this.contacts.get(person) ?? []),
      joined.gone,
    ]);
    this.joined.delete(joined.gone.id);
    return { status: 200, body: { undone: true } };
  }

  // The id is compared literally, as the real engine does.
  openItems(body: any, person: string): BookReply {
    if (!body || Object.keys(body).join() !== "contact")
      return fail(400, "invalid_request");
    const contact = (this.contacts.get(person) ?? []).find(
      (c) => c.id === body.contact,
    );
    // As the engine: another person's contact gives an empty list, not 404.
    if (!contact) return { status: 200, body: { items: [] } };
    const items = (this.openItemsOf.get(contact.id) ?? []).filter(
      (i) => !this.settled.has(`${person}|${i.thread}`),
    );
    return { status: 200, body: { items } };
  }

  // person|thread of open items that were answered: done or kept.
  private readonly settled = new Set<string>();

  readTimeline(body: any, person: string): BookReply {
    if (
      !body ||
      typeof body !== "object" ||
      Object.keys(body).some(
        (k) => !["contact", "cursor", "limit"].includes(k),
      ) ||
      typeof body.contact !== "string"
    )
      return fail(400, "invalid_request");
    const contact = this.find(person, body.contact);
    if (!contact) return fail(404, "not_found");
    const limit = body.limit ?? 50;
    const all =
      this.timeline.get(contact.id) ?? this.timeline.get(body.contact) ?? [];
    const fingerprint = `${person}|${contact.id}|${limit}`;
    let start = 0;
    if (body.cursor !== undefined) {
      const [f, o] = String(body.cursor).split("#");
      start = Number(o);
      if (f !== fingerprint || !Number.isInteger(start) || start < 0)
        return fail(400, "invalid_cursor");
    }
    const items = all.slice(start, start + limit);
    const next_cursor =
      start + limit < all.length ? `${fingerprint}#${start + limit}` : null;
    return { status: 200, body: { items, next_cursor } };
  }

  decide(body: any, person: string): BookReply {
    if (body?.kind === "open_item") return this.decideOpenItem(body, person);
    if (body?.kind === "same_person")
      return this.decideSamePerson(body, person);
    if (
      !body ||
      Object.keys(body).sort().join() !== "action,contact,kind,url" ||
      body.kind !== "linkedin" ||
      !["refuse", "set"].includes(body.action) ||
      typeof body.url !== "string" ||
      !LINKEDIN.test(body.url)
    )
      return fail(400, "invalid_request");
    const contact = this.find(person, body.contact);
    if (!contact) return fail(404, "not_found");
    const id = `linkedin-decision-${this.decisions.length + 1}`;
    this.decisions.push({ id, person, body, undone: false });
    this.newest.set(`${person}|${contact.id}`, id);
    contact.refused ??= [];
    this.before.set(id, {
      refused: [...contact.refused],
      linkedin: contact.linkedin,
    });
    if (body.action === "refuse") {
      contact.refused.push(body.url);
      if (contact.linkedin?.url === body.url) contact.linkedin = null;
    } else {
      contact.refused = contact.refused.filter((u) => u !== body.url);
      contact.linkedin = { url: body.url, from: "hand" };
    }
    return { status: 200, body: { decision: { id } } };
  }

  private decideOpenItem(body: any, person: string): BookReply {
    const keys = Object.keys(body).sort().join();
    if (
      !["action,kind,thread", "action,contact,kind,thread"].includes(keys) ||
      !["done", "keep", "them_waiting"].includes(body.action) ||
      typeof body.thread !== "string"
    )
      return fail(400, "invalid_request");
    if (body.contact !== undefined && !this.find(person, body.contact))
      return fail(404, "not_found");
    const key = `${person}|${body.thread}`;
    const id = `open-decision-${this.decisions.length + 1}`;
    this.decisions.push({ id, person, body, undone: false });
    this.newest.set(key, id);
    this.openBefore.set(id, this.settled.has(key));
    if (body.action === "done") this.settled.add(key);
    return { status: 200, body: { decision: { id } } };
  }

  private readonly openBefore = new Map<string, boolean>();

  hasDecision(id: string) {
    return this.decisions.some((d) => d.id === id);
  }

  undo(id: string, person: string): BookReply {
    const decision = this.decisions.find((d) => d.id === id);
    if (!decision || decision.person !== person) return fail(404, "not_found");
    // A repeated undo is answered as done.
    if (decision.undone) return { status: 200, body: { undone: true } };
    if (decision.body.kind === "same_person") {
      const answer = this.undoSamePerson(id, person, decision);
      if (answer.status === 200) decision.undone = true;
      return answer;
    }
    if (decision.body.kind === "open_item") {
      const key = `${person}|${decision.body.thread}`;
      if (this.newest.get(key) !== id) return fail(409, "undo_outdated");
      if (this.openBefore.get(id)) this.settled.add(key);
      else this.settled.delete(key);
      decision.undone = true;
      return { status: 200, body: { undone: true } };
    }
    const contact = this.find(person, decision.body.contact);
    if (this.newest.get(`${person}|${contact?.id}`) !== id)
      return fail(409, "undo_outdated");
    const before = this.before.get(id);
    if (!contact || !before) return fail(404, "not_found");
    contact.refused = before.refused;
    contact.linkedin = before.linkedin;
    decision.undone = true;
    return { status: 200, body: { undone: true } };
  }
}

function pairKey(person: string, a: FakeContact, b: FakeContact) {
  const key = (c: FakeContact) => [...c.addresses].sort().join(",");
  return `${person}|${[key(a), key(b)].sort().join("|")}`;
}

export function fakeContact(
  over: Partial<FakeContact> & { id: string },
): FakeContact {
  return {
    name: null,
    names: over.name ? [over.name] : [],
    addresses: [],
    handles: [],
    item_count: 0,
    newest_date: null,
    automatic: false,
    me: false,
    saved: false,
    written_to: false,
    linkedin: null,
    suggestions: [],
    ...over,
  };
}
