import { createHash, createHmac } from "node:crypto";
import { FakeProjects } from "@/__tests__/helpers/engine-fake-projects";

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
  hidden: boolean;
  runs: Map<string, { generation: number; seen: Map<string, number> }>;
};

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
  connections = new Map<string, Conn>();
  removedPeople = new Set<string>();
  // Answer 503 (or any status) to everything while set.
  down: number | null = null;
  // Process the next ingest, then lose the answer.
  loseNextAnswer = false;
  forced: {
    status: number;
    code: string;
    match: (r: FakeRequest) => boolean;
  }[] = [];
  slowMs = 0;
  projects = new FakeProjects((connectionId, itemId) => {
    const c = this.connections.get(connectionId);
    const item = c?.items.get(itemId);
    if (!c || c.hidden || !item || item.op !== "upsert") return null;
    return { personId: c.personId, source: c.source, item };
  });
  // Called with every request before it is answered.
  onRequest: ((r: FakeRequest) => Promise<void> | void) | null = null;

  constructor(
    serviceKey = "made-up-service-key",
    claimKey = "made-up-claim-key-of-32-characters!!",
  ) {
    this.serviceKey = serviceKey;
    this.claimKey = claimKey;
  }

  fetch = async (
    url: string | URL,
    init: RequestInit = {},
  ): Promise<Response> => {
    const method = init.method ?? "GET";
    const path = new URL(String(url)).pathname;
    const headers = init.headers as Record<string, string>;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const claim = headers["x-user-claim"]
      ? this.verify(headers["x-user-claim"])
      : null;
    const request: FakeRequest = { method, path, body, person: claim?.sub };
    this.requests.push(request);
    await this.onRequest?.(request);
    if (this.slowMs) await new Promise((r) => setTimeout(r, this.slowMs));

    if (this.down !== null)
      return reply(this.down, {
        error: { code: "storage_unavailable", message: "x" },
      });
    if (headers.authorization !== `Bearer ${this.serviceKey}`)
      return error(401, "invalid_credentials");
    const forced = this.forced.find((f) => f.match(request));
    if (forced) return error(forced.status, forced.code);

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
    if (path === "/v1/health/feeds")
      return reply(200, {
        connections: [],
        failed_deletions: [],
        oldest_waiting: null,
      });
    return error(404, "not_found");
  };

  ingestRequests() {
    return this.requests.filter((r) => r.path === "/v1/ingest");
  }

  visibleItems(connectionId: string) {
    const c = this.connections.get(connectionId);
    if (!c || c.hidden) return [];
    return [...c.items.values()].filter((i) => i.op === "upsert");
  }

  private ingest(b: any) {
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

    type Hit = Record<string, any> & { _date?: string };
    const hits: Hit[] = [];
    for (const [id, c] of this.connections) {
      if (c.personId !== claim.sub || c.hidden) continue;
      if (filters.source && !filters.source.includes(c.source)) continue;
      for (const item of c.items.values()) {
        if (item.op !== "upsert") continue;
        if (filters.kinds && !filters.kinds.includes(item.kind)) continue;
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

function error(status: number, code: string) {
  return reply(status, { error: { code, message: "made up" } });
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
