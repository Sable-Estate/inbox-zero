import { createHash, createHmac } from "node:crypto";
import { afterEach } from "vitest";
import { FakeProjects } from "@/__tests__/helpers/engine-fake-projects";
import { FakeBooks, FakeContacts } from "@/__tests__/helpers/engine-fake-books";
import { FakeWorkflows } from "@/__tests__/helpers/engine-fake-workflows";
import { FakeQuestions } from "@/__tests__/helpers/engine-fake-questions";

type Item = {
  item_id: string;
  version: number;
  op: string;
  title?: string;
  [k: string]: unknown;
};
type Conn = {
  personId: string;
  orgId: string;
  source: string;
  epoch: string;
  retired: Set<string>;
  items: Map<string, Item>;
  batches: Map<string, string>;
  generation: number;
  ownAddresses?: string[];
  hidden: boolean;
  runs: Map<string, { generation: number; seen: Map<string, number> }>;
};

// What the engine reads of each request body; any other field is a mistake
// of ours that the real engine would ignore, so the fake throws on it. The
// names come from the engine's own definitions.
const ITEM_FIELDS = [
  "item_id",
  "kind",
  "version",
  "op",
  "title",
  "people",
  "dates",
  "container",
  "links",
  "size",
  "mime",
  "labels",
  "bulk",
  "url",
  "last_verified_at",
];
const SEARCH_FILTER_FIELDS = [
  "kinds",
  "people",
  "tags",
  "item_tags",
  "subject",
  "dates",
  "source",
  "thread",
  "project",
];
const DECISION_FIELDS = {
  linkedin: ["kind", "action", "contact", "url"],
  open_item: ["kind", "action", "thread", "contact"],
  tag: ["kind", "action", "tag_id", "items", "threads"],
  same_person: ["kind", "action", "contacts"],
  project: ["kind", "action", "item", "project_id"],
};

// Fields inside a list that are not the engine's, named with the list.
function extraKeys(list: unknown, allowed: string[], name: string) {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) =>
    entry && typeof entry === "object"
      ? Object.keys(entry)
          .filter((k) => !allowed.includes(k))
          .map((k) => `${name}[].${k}`)
      : [],
  );
}

const KNOWN_FIELDS: { route: RegExp; method: string; fields: string[] }[] = [
  {
    route: /^\/v1\/ingest$/,
    method: "POST",
    fields: [
      "person_id",
      "org_id",
      "connection_id",
      "source",
      "epoch",
      "batch_id",
      "items",
      "own_addresses",
    ],
  },
  {
    route: /^\/v1\/reconcile$/,
    method: "POST",
    fields: [
      "connection_id",
      "epoch",
      "reconcile_id",
      "page",
      "final",
      "items",
    ],
  },
  {
    route: /^\/v1\/search$/,
    method: "POST",
    fields: ["query", "filters", "cursor", "limit"],
  },
  {
    route: /^\/v1\/address-books$/,
    method: "POST",
    fields: [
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
    ],
  },
  { route: /^\/v1\/contact-links$/, method: "POST", fields: ["links"] },
  {
    route: /^\/v1\/contacts$/,
    method: "POST",
    fields: ["words", "cursor", "limit", "address", "written_to", "linkedin"],
  },
  {
    route: /^\/v1\/timeline$/,
    method: "POST",
    fields: ["contact", "cursor", "limit"],
  },
  { route: /^\/v1\/open-items$/, method: "POST", fields: ["contact"] },
  {
    route: /^\/v1\/decisions$/,
    method: "POST",
    fields: [
      "kind",
      "action",
      "contact",
      "url",
      "tag_id",
      "items",
      "threads",
      "thread",
      "contacts",
      "item",
      "project_id",
    ],
  },
  { route: /^\/v1\/item-suggestions$/, method: "POST", fields: ["items"] },
  { route: /^\/v1\/decisions\/[^/]+\/undo$/, method: "POST", fields: [] },
  { route: /^\/v1\/tags$/, method: "POST", fields: ["name", "kind"] },
  { route: /^\/v1\/tags\/read$/, method: "POST", fields: ["items", "threads"] },
  { route: /^\/v1\/tags\/[^/]+$/, method: "POST", fields: ["name"] },
  {
    route: /^\/v1\/tags\/[^/]+\/items(\/remove)?$/,
    method: "POST",
    fields: ["items", "threads", "suggested"],
  },
  { route: /^\/v1\/subjects$/, method: "POST", fields: ["name", "type"] },
  {
    route: /^\/v1\/subjects\/[^/]+$/,
    method: "POST",
    fields: ["name", "archived", "owner_id"],
  },
  {
    route: /^\/v1\/subjects\/[^/]+\/members$/,
    method: "POST",
    fields: ["person_id"],
  },
  {
    route: /^\/v1\/subjects\/[^/]+\/shares$/,
    method: "POST",
    fields: ["connection_id", "item_id"],
  },
  { route: /^\/v1\/people\/[^/]+\/left$/, method: "POST", fields: ["org_id"] },
  {
    route: /^\/v1\/copies\/removed\/confirm$/,
    method: "POST",
    fields: ["share_ids"],
  },
];

const created: FakeEngine[] = [];
// A throw inside fetch is caught by the client as "unreachable"; this makes
// the test itself fail.
afterEach(() => {
  const found = created.flatMap((e) => e.unknownFields);
  created.length = 0;
  if (found.length)
    throw new Error(
      `Request with a field the engine does not know: ${found.join("; ")}`,
    );
});

export type FakeRequest = {
  method: string;
  path: string;
  body: any;
  person?: string;
};

// A small stand-in for the engine's behaviour, in process, with switches for
// the failures the link must survive.
export class FakeEngine {
  readonly serviceKey: string;
  readonly claimKey: string;
  requests: FakeRequest[] = [];
  unknownFields: string[] = [];
  connections = new Map<string, Conn>();
  removedPeople = new Set<string>();
  // Answer 503 (or any status) to everything while set.
  down: number | null = null;
  // Process the next ingest, then lose the answer.
  loseNextAnswer = false;
  // 400 to a batch that carries own_addresses or a bulk item, like an engine
  // from before those fields.
  noContactFields = false;
  // How that refusal is worded: the code, and the property it names, if any.
  refusalCode = "invalid_ingest";
  refusalField: string | undefined = undefined;
  forced: {
    status: number;
    code: string;
    field?: string;
    match: (r: FakeRequest) => boolean;
  }[] = [];
  slowMs = 0;
  projects = new FakeProjects((connectionId, itemId) => {
    const c = this.connections.get(connectionId);
    const item = c?.items.get(itemId);
    if (!c || c.hidden || !item || item.op !== "upsert") return null;
    return { personId: c.personId, source: c.source, item };
  });
  tags = new Map<
    string,
    { id: string; person: string; name: string; kind: string }
  >();
  // key: connection|item|tag
  tagUses = new Map<string, { suggested: boolean; refused: boolean }>();
  // Decisions of the newest engine: off by default (an older engine answers 404).
  decisionsOn = false;
  // An engine from before decisions took lists answers 400 to them.
  decisionListsOn = true;
  // The newest engine keeps every taken-off tag as a refusal.
  refusesTakeOff = false;
  decisions = new Map<
    string,
    {
      person: string;
      tagId: string;
      action: string;
      keys: string[];
      before: Map<string, { suggested: boolean; refused: boolean } | null>;
      undone: boolean;
    }
  >();
  // key: connection|item|tag, counted up by every change: a decision is
  // outdated when one of its keys changed after it.
  private readonly useVersion = new Map<string, number>();
  private readonly decisionVersions = new Map<string, Map<string, number>>();
  private tagSeq = 0;
  books = new FakeBooks();
  workflows = new FakeWorkflows();
  questions = new FakeQuestions(this.projects);
  people = new FakeContacts();
  // Called with every request before it is answered.
  onRequest: ((r: FakeRequest) => Promise<void> | void) | null = null;

  constructor(
    serviceKey = "made-up-service-key",
    claimKey = "made-up-claim-key-of-32-characters!!",
  ) {
    this.serviceKey = serviceKey;
    this.claimKey = claimKey;
    created.push(this);
  }

  fetch = async (
    url: string | URL,
    init: RequestInit = {},
  ): Promise<Response> => {
    const method = init.method ?? "GET";
    const path = new URL(String(url)).pathname;
    const headers = init.headers as Record<string, string>;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const needsBody =
      method === "POST" && /^\/v1\/decisions\/[^/]+\/undo$/.test(path);
    const claim = headers["x-user-claim"]
      ? this.verify(headers["x-user-claim"])
      : null;
    const request: FakeRequest = { method, path, body, person: claim?.sub };
    this.requests.push(request);
    this.checkFields(method, path, body);
    await this.onRequest?.(request);
    if (this.slowMs)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.slowMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        });
      });

    if (needsBody && body === undefined) return error(400, "invalid_json");
    if (this.down !== null)
      return reply(this.down, {
        error: { code: "storage_unavailable", message: "x" },
      });
    if (headers.authorization !== `Bearer ${this.serviceKey}`)
      return error(401, "invalid_credentials");
    const forced = this.forced.find((f) => f.match(request));
    if (forced) return error(forced.status, forced.code, forced.field);

    const serviceOnly =
      path === "/v1/ingest" ||
      path.startsWith("/v1/copies/") ||
      /^\/v1\/people\/[^/]+\/left$/.test(path);
    const needsClaim = !serviceOnly;
    if (needsClaim && !claim) return error(401, "invalid_claim");

    if (path === "/v1/ingest") {
      const response = this.ingest(body);
      if (this.loseNextAnswer && response.status === 200) {
        this.loseNextAnswer = false;
        throw new TypeError("fetch failed");
      }
      return response;
    }
    const projectAnswer = this.projects.handle(method, path, claim, body);
    if (projectAnswer) {
      const left = path.match(/^\/v1\/people\/([^/]+)\/left$/);
      if (left)
        for (const c of this.connections.values())
          if (c.personId === decodeURIComponent(left[1])) c.hidden = true;
      return reply(projectAnswer.status, projectAnswer.body);
    }
    if (path === "/v1/reconcile") return this.reconcile(claim!, body);
    if (path === "/v1/search") return this.search(claim!, body);
    const conn = path.match(/^\/v1\/connections\/(.+)$/);
    if (conn && method === "DELETE") {
      const c = this.connections.get(decodeURIComponent(conn[1]));
      if (c && c.personId !== claim!.sub) return error(403, "forbidden");
      if (c) c.hidden = true;
      return reply(202, { hidden: true });
    }
    const person = path.match(/^\/v1\/people\/(.+)$/);
    if (person && method === "DELETE") {
      if (decodeURIComponent(person[1]) !== claim!.sub)
        return error(403, "forbidden");
      this.removedPeople.add(claim!.sub);
      this.projects.personErased(claim!.sub);
      for (const c of this.connections.values())
        if (c.personId === claim!.sub) c.hidden = true;
      return reply(202, { hidden: true });
    }
    if (path === "/v1/address-books") {
      const r =
        method === "GET"
          ? this.books.list(claim!.sub, this.connections)
          : this.books.page(
              body,
              claim!.sub,
              this.connections.get(body?.connection_id),
            );
      return reply(r.status, r.body);
    }
    if (method === "POST" && path === "/v1/contacts") {
      const r = this.people.list(body, claim!.sub);
      return reply(r.status, r.body);
    }
    if (method === "POST" && path === "/v1/timeline") {
      const r = this.people.readTimeline(body, claim!.sub);
      return reply(r.status, r.body);
    }
    const oneContact = path.match(/^\/v1\/contacts\/([^/]+)$/);
    if (method === "GET" && oneContact) {
      const r = this.people.get(decodeURIComponent(oneContact[1]), claim!.sub);
      return reply(r.status, r.body);
    }
    if (method === "POST" && path === "/v1/open-items") {
      const r = this.people.openItems(body, claim!.sub);
      return reply(r.status, r.body);
    }
    const linkedinUndo = path.match(/^\/v1\/decisions\/([^/]+)\/undo$/);
    if (
      linkedinUndo &&
      method === "POST" &&
      this.people.hasDecision(decodeURIComponent(linkedinUndo[1]))
    ) {
      const r = this.people.undo(
        decodeURIComponent(linkedinUndo[1]),
        claim!.sub,
      );
      return reply(r.status, r.body);
    }
    // A tag decision shares the path with the LinkedIn one; its kind tells them apart.
    if (
      method === "POST" &&
      path === "/v1/decisions" &&
      ["linkedin", "open_item", "same_person"].includes(body?.kind)
    ) {
      const r = this.people.decide(body, claim!.sub);
      return reply(r.status, r.body);
    }
    if (path === "/v1/contact-links" && method === "POST") {
      const r = this.books.contactLinks(body, claim!.sub, this.connections);
      return reply(r.status, r.body);
    }
    const tagReply =
      this.tagRoute(method, path, body, claim!) ??
      this.workflows.route(method, path, body, claim!) ??
      this.questions.route(method, path, body, claim!);
    if (tagReply) return tagReply;
    if (path === "/v1/health/feeds")
      return reply(200, {
        connections: [],
        failed_deletions: [],
        oldest_waiting: null,
      });
    return error(404, "not_found");
  };

  private checkFields(method: string, path: string, body: any) {
    if (body === undefined || body === null || typeof body !== "object") return;
    // The workflow routes check their own bodies and answer 400.
    if (path.startsWith("/v1/workflows") || path.startsWith("/v1/questions"))
      return;
    const known = KNOWN_FIELDS.find(
      (k) => k.method === method && k.route.test(path),
    );
    const unknown = known
      ? Object.keys(body).filter((k) => !known.fields.includes(k))
      : Object.keys(body);
    if (path === "/v1/ingest" || path === "/v1/reconcile")
      for (const item of body.items ?? [])
        unknown.push(
          ...Object.keys(item).filter(
            (k) =>
              !ITEM_FIELDS.includes(k) &&
              !(path === "/v1/reconcile" && ["item_id", "version"].includes(k)),
          ),
        );
    if (path === "/v1/decisions") {
      const own =
        body.kind === "linkedin"
          ? DECISION_FIELDS.linkedin
          : body.kind === "open_item"
            ? DECISION_FIELDS.open_item
            : body.kind === "same_person"
              ? DECISION_FIELDS.same_person
              : body.kind === "project"
                ? DECISION_FIELDS.project
                : DECISION_FIELDS.tag;
      unknown.push(...Object.keys(body).filter((k) => !own.includes(k)));
    }
    if (path === "/v1/decisions" && body.kind === "project")
      unknown.push(
        ...Object.keys(body.item ?? {})
          .filter((k) => !["connection_id", "item_id"].includes(k))
          .map((k) => `item.${k}`),
      );
    if (path === "/v1/contact-links")
      unknown.push(
        ...extraKeys(
          body.links,
          ["connection_id", "item_id", "address", "linkedin"],
          "links",
        ),
      );
    if (
      path === "/v1/decisions" ||
      path === "/v1/item-suggestions" ||
      path === "/v1/tags/read" ||
      /^\/v1\/tags\/[^/]+\/items(\/remove)?$/.test(path)
    )
      unknown.push(
        ...extraKeys(body.items, ["connection_id", "item_id"], "items"),
        ...extraKeys(body.threads, ["connection_id", "thread"], "threads"),
      );
    if (path === "/v1/search")
      unknown.push(
        ...Object.keys(body.filters ?? {}).filter(
          (k) => !SEARCH_FILTER_FIELDS.includes(k),
        ),
      );
    if (!unknown.length) return;
    const message = `${method} ${path}: ${unknown.join(", ")}`;
    this.unknownFields.push(message);
    throw new Error(message);
  }

  ingestRequests() {
    return this.requests.filter((r) => r.path === "/v1/ingest");
  }

  visibleItems(connectionId: string) {
    const c = this.connections.get(connectionId);
    if (!c || c.hidden) return [];
    return [...c.items.values()].filter((i) => i.op === "upsert");
  }

  private ingest(b: any) {
    if (
      this.noContactFields &&
      (b.own_addresses !== undefined ||
        (b.items as Item[]).some((i) => "bulk" in i))
    )
      return error(400, this.refusalCode, this.refusalField);
    if (this.removedPeople.has(b.person_id))
      return error(409, "person_removed");
    let c = this.connections.get(b.connection_id);
    if (!c) {
      c = {
        personId: b.person_id,
        orgId: b.org_id,
        source: b.source,
        epoch: b.epoch,
        retired: new Set(),
        items: new Map(),
        batches: new Map(),
        generation: 0,
        hidden: false,
        runs: new Map(),
      };
      this.connections.set(b.connection_id, c);
    }
    if (c.hidden) return error(409, "connection_removed");
    if (c.retired.has(b.epoch)) return error(409, "retired_epoch");
    if (c.epoch !== b.epoch) {
      c.retired.add(c.epoch);
      c.epoch = b.epoch;
      c.items = new Map();
    }
    const hash = createHash("sha256")
      .update(JSON.stringify(b.items))
      .digest("hex");
    const previous = c.batches.get(b.batch_id);
    if (previous !== undefined) {
      if (previous !== hash) return error(409, "batch_reused");
      return reply(200, {
        batch_id: b.batch_id,
        applied: 0,
        repeated: true,
        indexed_through: new Date().toISOString(),
      });
    }
    if (Array.isArray(b.own_addresses)) c.ownAddresses = b.own_addresses;
    let applied = 0;
    for (const item of b.items as Item[]) {
      const current = c.items.get(item.item_id);
      if (current && current.version >= item.version) continue;
      c.items.set(item.item_id, item);
      applied++;
    }
    c.batches.set(b.batch_id, hash);
    c.generation++;
    return reply(200, {
      batch_id: b.batch_id,
      applied,
      repeated: false,
      indexed_through: new Date().toISOString(),
    });
  }

  private reconcile(claim: { sub: string }, b: any) {
    const c = this.connections.get(b.connection_id);
    if (!c) return error(403, "connection_forbidden");
    if (c.hidden || c.epoch !== b.epoch)
      return error(409, "connection_unavailable");
    if (c.personId !== claim.sub) return error(403, "forbidden");
    let run = c.runs.get(b.reconcile_id);
    if (!run) {
      if (b.page !== 0) return error(409, "page_out_of_order");
      run = { generation: c.generation, seen: new Map() };
      c.runs.set(b.reconcile_id, run);
    }
    if (run.generation !== c.generation) return error(409, "reconcile_restart");
    for (const i of b.items) run.seen.set(i.item_id, i.version);
    const indexed = new Map(
      [...c.items]
        .filter(([, i]) => i.op === "upsert")
        .map(([id, i]) => [id, i.version]),
    );
    // Each answer names the items of its own page only.
    const page = b.items as { item_id: string; version: number }[];
    const missing = page
      .filter((i) => !indexed.has(i.item_id))
      .map((i) => i.item_id);
    const stale = page
      .filter((i) => (indexed.get(i.item_id) ?? i.version) !== i.version)
      .map((i) => i.item_id);
    const extra = b.final
      ? [...indexed.keys()].filter((id) => !run!.seen.has(id))
      : [];
    if (b.final) for (const id of extra) c.items.delete(id);
    return reply(200, { missing, stale, extra, complete: b.final });
  }

  private search(claim: { sub: string }, b: any) {
    const fold = (value: unknown) =>
      String(value ?? "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/ß/g, "ss")
        .replace(/ø/g, "o")
        .replace(/ł/g, "l")
        .replace(/ς/g, "σ");
    const words = String(b.query ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map(fold);
    const filters = b.filters ?? {};
    const subject =
      filters.subject === undefined ? null : fold(filters.subject);
    const thread = filters.thread as string | undefined;
    const limit = b.limit ?? 50;
    const fingerprint = JSON.stringify([claim.sub, b.query ?? "", filters]);
    let offset = 0;
    if (b.cursor) {
      const decoded = decodeCursor(b.cursor);
      if (!decoded || decoded.f !== fingerprint)
        return error(400, "invalid_cursor");
      offset = decoded.o;
    }

    const wantedTags = filters.item_tags as string[] | undefined;
    if (wantedTags) {
      for (const t of wantedTags) {
        const tag = this.tags.get(t);
        if (!tag || tag.person !== claim.sub) return error(404, "not_found");
      }
    }

    type Hit = Record<string, any> & { _date?: string };
    const hits: Hit[] = [];
    for (const [id, c] of this.connections) {
      if (c.personId !== claim.sub || c.hidden) continue;
      if (filters.source && !filters.source.includes(c.source)) continue;
      for (const item of c.items.values()) {
        if (item.op !== "upsert") continue;
        if (filters.kinds && !filters.kinds.includes(item.kind)) continue;
        if (
          wantedTags &&
          !wantedTags.every(
            (t) =>
              this.tagUses.get(`${id}|${item.item_id}|${t}`)?.suggested ===
              false,
          )
        )
          continue;
        const title = fold(item.title);
        const labels = ((item.labels ?? []) as string[]).map(fold);
        const people = (item.people ?? []) as {
          name?: string;
          address?: string;
          handle?: string;
        }[];
        const personFields = people.flatMap((p) =>
          [p.name, p.address, p.handle].filter(Boolean).map(fold),
        );
        if (thread) {
          const links = (item.links ?? {}) as {
            provider_thread_id?: string;
            message_id?: string;
            in_reply_to?: string;
            references?: string[];
          };
          const ids = [
            links.provider_thread_id,
            links.message_id,
            links.in_reply_to,
            ...(links.references ?? []),
          ];
          if (!ids.includes(thread)) continue;
        }
        if (filters.project !== undefined) {
          const subjectRow = this.projects.subjects.get(filters.project);
          if (
            !subjectRow?.members.has(claim.sub) ||
            !this.projects
              .copiesOf(filters.project)
              .some((x) => x.connectionId === id && x.itemId === item.item_id)
          )
            continue;
        }
        if (subject !== null && !title.includes(subject)) continue;
        if (filters.people) {
          const ok = (filters.people as (string | string[])[]).every(
            (entry) => {
              const alts = Array.isArray(entry) ? entry : [entry];
              return alts.some((a) => {
                const fa = fold(a);
                return people.some(
                  (p) => fold(p.address) === fa || fold(p.handle) === fa,
                );
              });
            },
          );
          if (!ok) continue;
        }
        const dates = (item.dates ?? {}) as {
          sent_at?: string;
          created_at?: string;
          start_at?: string;
        };
        const dateStr = dates.sent_at ?? dates.created_at ?? dates.start_at;
        if (filters.dates?.from && (!dateStr || dateStr < filters.dates.from))
          continue;
        if (filters.dates?.to && (!dateStr || dateStr > filters.dates.to))
          continue;
        const matched: string[] = [];
        let all = true;
        for (const w of words) {
          const inTitle = title.includes(w);
          const inLabel = labels.some((l) => l.includes(w));
          const inPerson = personFields.some((p) => p.includes(w));
          if (!inTitle && !inLabel && !inPerson) {
            all = false;
            break;
          }
          matched.push(`query:${w}`);
          if (inTitle) matched.push(`query:${w}:title`);
          if (inLabel) matched.push(`query:${w}:label`);
          if (inPerson) matched.push(`query:${w}:person`);
        }
        if (!all) continue;
        if (subject !== null) matched.push("filter:subject");
        if (filters.people) matched.push("filter:people");
        if (filters.project !== undefined) matched.push("filter:project");
        if (thread) matched.push("filter:thread");
        hits.push({
          ...item,
          connection_id: id,
          source: c.source,
          matched,
          _date: dateStr,
        });
      }
    }

    hits.sort((a, b) => {
      const ta = a._date ? Date.parse(a._date) : Number.NEGATIVE_INFINITY;
      const tb = b._date ? Date.parse(b._date) : Number.NEGATIVE_INFINITY;
      if (tb !== ta) return tb - ta;
      const ka = `${a.connection_id}|${a.item_id}`;
      const kb = `${b.connection_id}|${b.item_id}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

    const counts = new Map<string, number>();
    for (const i of hits) {
      const key = `${i.source}|${i.kind}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const groups = [...counts].map(([key, count]) => {
      const [source, kind] = key.split("|");
      return { source, kind, count };
    });
    const items = hits
      .slice(offset, offset + limit)
      .map(({ _date, ...rest }) => rest);
    const next_cursor =
      offset + limit < hits.length
        ? encodeCursor({ o: offset + limit, f: fingerprint })
        : null;
    return reply(200, {
      groups,
      items,
      next_cursor,
      indexed_through: {},
      live_sources: [],
    });
  }

  private visible(person: string, connectionId: string) {
    const c = this.connections.get(connectionId);
    return c && !c.hidden && c.personId === person ? c : null;
  }

  private threadItems(person: string, connectionId: string, thread: string) {
    const c = this.visible(person, connectionId);
    if (!c) return [];
    return [...c.items.values()].filter(
      (i) =>
        i.op === "upsert" &&
        i.kind === "email" &&
        (i.links as { provider_thread_id?: string } | undefined)
          ?.provider_thread_id === thread,
    );
  }

  // Resolves targets to visible items; the rest is named in `missing`.
  private resolveTargets(person: string, b: any) {
    const found = new Map<string, { connection_id: string; item_id: string }>();
    const missing = { items: [] as unknown[], threads: [] as unknown[] };
    for (const r of b.items ?? []) {
      const c = this.visible(person, r.connection_id);
      const item = c?.items.get(r.item_id);
      if (item && item.op === "upsert")
        found.set(`${r.connection_id}|${r.item_id}`, r);
      else missing.items.push(r);
    }
    for (const r of b.threads ?? []) {
      const list = this.threadItems(person, r.connection_id, r.thread);
      if (!list.length) missing.threads.push(r);
      for (const i of list)
        found.set(`${r.connection_id}|${i.item_id}`, {
          connection_id: r.connection_id,
          item_id: i.item_id,
        });
    }
    return { found: [...found.values()], missing };
  }

  private usesOf(person: string, connectionId: string, itemId: string) {
    const out: unknown[] = [];
    for (const [key, use] of this.tagUses) {
      const [c, i, t] = key.split("|");
      if (c !== connectionId || i !== itemId || use.refused) continue;
      const tag = this.tags.get(t);
      if (!tag || tag.person !== person) continue;
      out.push({
        id: tag.id,
        name: tag.name,
        kind: tag.kind,
        ...(use.suggested ? { suggested: true } : {}),
      });
    }
    return out;
  }

  private tagRoute(
    method: string,
    path: string,
    b: any,
    claim: { sub: string; org: string },
  ): Response | null {
    const own = (id: string) => {
      const t = this.tags.get(id);
      return t && t.person === claim.sub ? t : null;
    };
    const shape = (t: {
      id: string;
      person: string;
      name: string;
      kind: string;
    }) => ({
      id: t.id,
      person_id: t.person,
      org_id: claim.org,
      name: t.name,
      kind: t.kind,
    });
    if (path === "/v1/tags" && method === "GET")
      return reply(200, {
        tags: [...this.tags.values()]
          .filter((t) => t.person === claim.sub)
          .map(shape),
      });
    if (path === "/v1/tags" && method === "POST") {
      if (!b?.name || !b?.kind) return error(400, "invalid_request");
      const same = [...this.tags.values()].find(
        (t) =>
          t.person === claim.sub &&
          t.kind === b.kind &&
          t.name.toLowerCase() === String(b.name).toLowerCase(),
      );
      if (same) return reply(200, shape(same));
      const tag = {
        id: `tag-${++this.tagSeq}`,
        person: claim.sub,
        name: String(b.name),
        kind: String(b.kind),
      };
      this.tags.set(tag.id, tag);
      return reply(200, shape(tag));
    }
    if (path === "/v1/tags/read") {
      const { found, missing } = this.resolveTargets(claim.sub, {
        items: b.items,
      });
      const threads = (b.threads ?? []).map(
        (r: { connection_id: string; thread: string }) => {
          const merged = new Map<string, any>();
          for (const i of this.threadItems(
            claim.sub,
            r.connection_id,
            r.thread,
          ))
            for (const u of this.usesOf(
              claim.sub,
              r.connection_id,
              i.item_id,
            ) as any[]) {
              const prev = merged.get(u.id);
              if (!prev || (prev.suggested && !u.suggested))
                merged.set(u.id, u);
            }
          return { ...r, tags: [...merged.values()] };
        },
      );
      const missingThreads = (b.threads ?? []).filter(
        (r: any) =>
          !this.threadItems(claim.sub, r.connection_id, r.thread).length,
      );
      return reply(200, {
        items: found.map((r) => ({
          ...r,
          tags: this.usesOf(claim.sub, r.connection_id, r.item_id),
        })),
        threads: threads.filter(
          (t: any) =>
            !missingThreads.some(
              (m: any) =>
                m.thread === t.thread && m.connection_id === t.connection_id,
            ),
        ),
        missing: { items: missing.items, threads: missingThreads },
      });
    }
    const one = path.match(/^\/v1\/tags\/([^/]+)$/);
    if (one) {
      const tag = own(decodeURIComponent(one[1]));
      if (!tag) return error(404, "not_found");
      if (method === "DELETE") {
        this.tags.delete(tag.id);
        for (const key of [...this.tagUses.keys()])
          if (key.endsWith(`|${tag.id}`)) this.tagUses.delete(key);
        return reply(200, { removed: true });
      }
      if (!b?.name) return error(400, "invalid_request");
      const taken = [...this.tags.values()].find(
        (t) =>
          t.person === claim.sub &&
          t.id !== tag.id &&
          t.kind === tag.kind &&
          t.name.toLowerCase() === String(b.name).toLowerCase(),
      );
      if (taken) return error(409, "tag_exists");
      tag.name = String(b.name);
      return reply(200, shape(tag));
    }
    if (path === "/v1/item-suggestions" && method === "POST")
      return this.itemSuggestionReply(b, claim.sub);
    if (
      path === "/v1/decisions" &&
      method === "POST" &&
      b?.kind === "project"
    ) {
      if (!this.decisionsOn) return error(404, "not_found");
      const ref = b.item;
      if (
        b.action !== "refuse" ||
        typeof b.project_id !== "string" ||
        typeof ref?.connection_id !== "string" ||
        typeof ref?.item_id !== "string"
      )
        return error(400, "invalid_request");
      const item = this.visible(claim.sub, ref.connection_id)?.items.get(
        ref.item_id,
      );
      if (item?.op !== "upsert") return error(404, "not_found");
      const key = `${claim.sub}|${ref.connection_id}|${ref.item_id}|${b.project_id}`;
      this.projectRefusals.add(key);
      const id = `project-decision-${this.projectDecisions.size + 1}`;
      this.projectDecisions.set(id, { person: claim.sub, key, undone: false });
      return reply(200, { decision: { id } });
    }
    if (path === "/v1/decisions" && method === "POST") {
      if (!this.decisionsOn) return error(404, "not_found");
      // Strict like the engine: one field too many, or a field of another
      // kind, is a 400.
      const known = ["kind", "action", "tag_id", "items", "threads"];
      const lists = [b?.items, b?.threads].filter((l) => l !== undefined);
      if (
        !b ||
        typeof b !== "object" ||
        Object.keys(b).some((k) => !known.includes(k)) ||
        b.kind !== "tag" ||
        !["refuse", "accept"].includes(b.action) ||
        typeof b.tag_id !== "string" ||
        lists.length === 0 ||
        lists.some((l) => !Array.isArray(l) || l.length > 500) ||
        lists
          .flat()
          .some(
            (r) =>
              !r ||
              typeof r.connection_id !== "string" ||
              (typeof r.item_id !== "string" && typeof r.thread !== "string"),
          ) ||
        (!this.decisionListsOn && lists.length > 0)
      )
        return error(400, "invalid_request");
      const tag = own(b.tag_id);
      if (!tag) return error(404, "not_found");
      const { found } = this.resolveTargets(claim.sub, b);
      const keys = found.map(
        (r) => `${r.connection_id}|${r.item_id}|${tag.id}`,
      );
      // The same click twice is one decision.
      for (const [id, d] of this.decisions)
        if (
          !d.undone &&
          d.person === claim.sub &&
          d.tagId === tag.id &&
          d.action === b.action &&
          d.keys.join() === keys.join()
        )
          return reply(200, { decision: { id } });
      const before = new Map<
        string,
        { suggested: boolean; refused: boolean } | null
      >();
      for (const key of keys) {
        const use = this.tagUses.get(key);
        before.set(key, use ? { ...use } : null);
        this.tagUses.set(
          key,
          b.action === "accept"
            ? { suggested: false, refused: false }
            : { suggested: use?.suggested ?? true, refused: true },
        );
        this.touch(key);
      }
      const id = `decision-${this.decisions.size + 1}`;
      this.decisions.set(id, {
        person: claim.sub,
        tagId: tag.id,
        action: b.action,
        keys,
        before,
        undone: false,
      });
      this.decisionVersions.set(
        id,
        new Map(keys.map((k) => [k, this.useVersion.get(k) ?? 0])),
      );
      return reply(200, { decision: { id } });
    }
    const undo = path.match(/^\/v1\/decisions\/([^/]+)\/undo$/);
    if (undo && method === "POST") {
      if (!this.decisionsOn) return error(404, "not_found");
      const id = decodeURIComponent(undo[1]);
      const refusal = this.projectDecisions.get(id);
      if (refusal) {
        if (refusal.person !== claim.sub) return error(404, "not_found");
        this.projectRefusals.delete(refusal.key);
        refusal.undone = true;
        return reply(200, { undone: true });
      }
      const d = this.decisions.get(id);
      if (!d || d.person !== claim.sub) return error(404, "not_found");
      // A repeated undo is answered as done.
      if (d.undone) return reply(200, { undone: true });
      const seen = this.decisionVersions.get(id);
      if (d.keys.some((k) => (this.useVersion.get(k) ?? 0) !== seen?.get(k)))
        return error(409, "undo_outdated");
      for (const [key, was] of d.before) {
        const [connectionId, itemId] = key.split("|");
        // An item gone meanwhile is skipped.
        const item = this.visible(claim.sub, connectionId)?.items.get(itemId);
        if (item?.op !== "upsert") continue;
        if (was) this.tagUses.set(key, was);
        else this.tagUses.delete(key);
        this.touch(key);
      }
      d.undone = true;
      return reply(200, { undone: true });
    }
    const act = path.match(/^\/v1\/tags\/([^/]+)\/items(\/remove)?$/);
    if (act) {
      const tag = own(decodeURIComponent(act[1]));
      if (!tag) return error(404, "not_found");
      if (!b?.items && !b?.threads) return error(400, "invalid_request");
      const { found, missing } = this.resolveTargets(claim.sub, b);
      let n = 0;
      for (const r of found) {
        const key = `${r.connection_id}|${r.item_id}|${tag.id}`;
        const use = this.tagUses.get(key);
        this.touch(key);
        if (act[2]) {
          if (!use || use.refused) continue;
          if (use.suggested || this.refusesTakeOff) use.refused = true;
          else this.tagUses.delete(key);
          n++;
        } else if (b.suggested) {
          if (use?.refused) continue;
          // A suggestion through a thread keeps what was accepted.
          if (use && !use.suggested && b.threads?.length) continue;
          this.tagUses.set(key, { suggested: true, refused: false });
          n++;
        } else {
          this.tagUses.set(key, { suggested: false, refused: false });
          n++;
        }
      }
      const missed =
        missing.items.length || missing.threads.length ? { missing } : {};
      return reply(
        200,
        act[2] ? { removed: n, ...missed } : { tagged: n, ...missed },
      );
    }
    return null;
  }

  // What the engine would suggest, made up by the test: person|connection|item.
  itemSuggestions = new Map<string, Record<string, unknown>[]>();
  private readonly projectRefusals = new Set<string>();
  private readonly projectDecisions = new Map<
    string,
    { person: string; key: string; undone: boolean }
  >();

  suggestForItem(
    person: string,
    connectionId: string,
    itemId: string,
    suggestion: Record<string, unknown>,
  ) {
    const key = `${person}|${connectionId}|${itemId}`;
    this.itemSuggestions.set(key, [
      ...(this.itemSuggestions.get(key) ?? []),
      suggestion,
    ]);
  }

  private itemSuggestionReply(b: any, person: string) {
    const items = b?.items;
    if (
      !Array.isArray(items) ||
      !items.length ||
      items.some(
        (r) =>
          typeof r?.connection_id !== "string" ||
          typeof r?.item_id !== "string",
      )
    )
      return error(400, "invalid_request");
    const suggestions = items.flatMap((r) => {
      const item = this.visible(person, r.connection_id)?.items.get(r.item_id);
      if (item?.op !== "upsert") return [];
      const own = this.itemSuggestions.get(
        `${person}|${r.connection_id}|${r.item_id}`,
      );
      return (own ?? [])
        .filter((x) => {
          if (x.kind === "project")
            return !this.projectRefusals.has(
              `${person}|${r.connection_id}|${r.item_id}|${x.project_id}`,
            );
          const use = this.tagUses.get(
            `${r.connection_id}|${r.item_id}|${x.tag_id}`,
          );
          return !use;
        })
        .sort((m, n) => Number(n.strength) - Number(m.strength))
        .slice(0, 2)
        .map((x) => ({ ...x, item: r }));
    });
    return reply(200, { suggestions });
  }

  private touch(key: string) {
    this.useVersion.set(key, (this.useVersion.get(key) ?? 0) + 1);
  }

  private verify(token: string): { sub: string; org: string } | null {
    const [h, p, s] = token.split(".");
    const expected = createHmac("sha256", this.claimKey)
      .update(`${h}.${p}`)
      .digest("base64url");
    if (s !== expected) return null;
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    return payload.exp * 1000 > Date.now() ? payload : null;
  }
}

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function encodeCursor(value: { o: number; f: string }) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeCursor(cursor: string): { o: number; f: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString());
    return typeof parsed?.o === "number" && typeof parsed?.f === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function error(status: number, code: string, field?: string) {
  return reply(status, {
    error: { code, message: "made up", ...(field ? { field } : {}) },
  });
}

export function makeItems(count: number, prefix = "item", version = 1): Item[] {
  return Array.from({ length: count }, (_, i) => ({
    item_id: `${prefix}-${i}`,
    kind: "email",
    version,
    op: "upsert",
    title: `Made-up title ${prefix} ${i}`,
  }));
}
