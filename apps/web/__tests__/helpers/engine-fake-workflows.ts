import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

// Strict shapes written from the engine's published table, not from our types:
// a request with one unknown field, also inside a trigger or step, is a 400.
const text = z.string().max(2000);
const list = (item: z.ZodType) => z.array(item).max(200);
const address = z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
const to = z
  .array(z.union([address, z.enum(["sender", "thread", "me", "channel"])]))
  .min(1)
  .max(200);

const INSIDE = [
  "find",
  "ask",
  "draft",
  "save_output",
  "tag",
  "move",
  "archive",
  "delete",
  "create_event",
  "notify_me",
] as const;
const OUTGOING = ["send", "reply", "forward", "post", "invite"] as const;

const match = z.strictObject({
  sources: list(text).optional(),
  people: list(text).optional(),
  words: list(text).optional(),
  tags: list(text).optional(),
  subject_id: text.optional(),
});
const trigger = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("hand") }),
  z.strictObject({
    type: z.literal("schedule"),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    time_zone: text.min(1),
  }),
  z.strictObject({ type: z.literal("new_item"), match }),
]);
const step = z
  .strictObject({
    id: text.min(1),
    do: z.enum([...INSIDE, ...OUTGOING]),
    instruction: text,
    source: text.optional(),
    connection_id: text.optional(),
    subject_id: text.optional(),
    to: to.optional(),
  })
  .superRefine((s, ctx) => {
    const outgoing = (OUTGOING as readonly string[]).includes(s.do);
    if (outgoing !== (s.to !== undefined))
      ctx.addIssue({ code: "custom", message: "to only on outgoing steps" });
    if (s.connection_id && !s.source)
      ctx.addIssue({ code: "custom", message: "connection_id needs source" });
  });
const steps = z
  .array(step)
  .min(1)
  .max(100)
  .refine((all) => new Set(all.map((s) => s.id)).size === all.length, {
    message: "ids must be unique",
  });
const content = {
  name: text.min(1),
  kind: z.enum(["rule", "workflow"]),
  trigger,
  steps,
  app: text.min(1),
  request_id: text.min(1),
  confirm: z.boolean().optional(),
};
const createBody = z.strictObject(content);
const editBody = z.strictObject({ ...content, from: z.number().int().min(1) });
const restoreBody = z.strictObject({
  version: z.number().int().min(1),
  from: z.number().int().min(1),
  confirm: z.boolean().optional(),
});
const hashBody = z.strictObject({ outgoing_hash: z.string().min(1) });
const emptyBody = z.strictObject({});
const runsBody = z.strictObject({ before: z.string().nullable().optional() });

export const workflowAnswer = z.strictObject({
  id: z.string(),
  version: z.number().int(),
  name: z.string(),
  kind: z.enum(["rule", "workflow"]),
  trigger,
  steps,
  app: z.string(),
  request_id: z.string(),
  copied_from: z.string().nullable(),
  outgoing: z.boolean(),
  outgoing_hash: z.string().nullable(),
  confirmed: z.boolean(),
  state: z.enum(["ready", "off", "needs_confirmation"]),
  missing_mailboxes: z.array(
    z.strictObject({ connection_id: z.string(), source: z.string() }),
  ),
});

export type FakeWorkflowRun = {
  id: string;
  workflow_id: string;
  version: number;
  app: string;
  by_hand: boolean;
  created_at: string;
  steps: unknown[];
  reports: { id: string; status: string; code?: string }[];
  finished: boolean;
  step_states: { id: string; status: string }[];
};

type Content = z.infer<typeof createBody> & { version: number };
type Stored = {
  id: string;
  owner: string;
  org: string;
  shared: boolean;
  versions: Content[];
  on: Map<string, boolean>;
  // person -> hash (and version, for colleagues) they allowed
  allowed: Map<string, { hash: string; version: number }>;
  answers: Map<string, unknown>;
};

type Result = { status: number; body: unknown };
type Claim = { sub: string; org: string };

export class FakeWorkflows {
  workflows = new Map<string, Stored>();
  runs = new Map<string, FakeWorkflowRun[]>(); // key: person|workflowId
  // Connections that are no longer linked.
  unlinked = new Set<string>();
  // People the engine doesn't know yet; a first save makes them known.
  unknownPeople = new Set<string>();
  private readonly createdByRequest = new Map<string, string>();

  // Answers null for paths that are not workflow paths.
  route(
    method: string,
    path: string,
    body: unknown,
    claim: Claim,
  ): Response | null {
    const match = path.match(
      /^\/v1\/workflows(?:\/([^/]+)(?:\/(versions|restore|on|off|confirm|share|unshare|file|runs\/list))?)?$/,
    );
    if (!match) return null;
    const id = match[1] ? decodeURIComponent(match[1]) : undefined;
    const result = this.handle(method, id, match[2], body, claim);
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  }

  addRun(person: string, workflowId: string, run: Partial<FakeWorkflowRun>) {
    const key = `${person}|${workflowId}`;
    const stored = this.workflows.get(workflowId);
    const full: FakeWorkflowRun = {
      id: randomUUID(),
      workflow_id: workflowId,
      version: stored?.versions.at(-1)?.version ?? 1,
      app: "raven-elite",
      by_hand: false,
      created_at: new Date().toISOString(),
      steps: stored?.versions.at(-1)?.steps ?? [],
      reports: [],
      finished: true,
      step_states: [],
      ...run,
    };
    this.runs.set(key, [full, ...(this.runs.get(key) ?? [])]);
    return full;
  }

  private handle(
    method: string,
    id: string | undefined,
    sub: string | undefined,
    body: unknown,
    claim: Claim,
  ): Result {
    const person = claim.sub;
    if (this.unknownPeople.has(person) && !(method === "POST" && !id))
      return fail(403, "person_forbidden");

    if (!id) {
      if (method === "GET") {
        const visible = [...this.workflows.values()].filter((w) =>
          this.canRead(w, claim),
        );
        return ok({
          workflows: visible.map((w) => this.view(w, person)),
          count: visible.length,
        });
      }
      if (method === "POST") return this.create(body, claim);
      return fail(404, "not_found");
    }

    const stored = this.workflows.get(id);
    if (!stored || !this.canRead(stored, claim)) return fail(404, "not_found");
    const owner = stored.owner === person;

    if (!sub) {
      if (method === "GET") return ok(this.view(stored, person));
      if (method === "DELETE") {
        if (!owner) return fail(404, "not_found");
        this.workflows.delete(id);
        return ok({ removed: true });
      }
      if (method === "POST") return this.edit(stored, body, claim);
      return fail(404, "not_found");
    }

    switch (sub) {
      case "versions": {
        if (!owner || method !== "GET") return fail(404, "not_found");
        const versions = [...stored.versions]
          .reverse()
          .map((v) => this.view(stored, person, v));
        return ok({ versions, count: versions.length });
      }
      case "restore":
        return owner
          ? this.restore(stored, body, person)
          : fail(404, "not_found");
      case "on":
      case "off": {
        if (!valid(emptyBody, body)) return fail(400, "invalid_body");
        const latest = stored.versions.at(-1)!;
        if (sub === "on" && this.missing(latest).length)
          return fail(409, "workflow_mailbox_missing");
        stored.on.set(person, sub === "on");
        return this.answer(stored, person);
      }
      case "confirm": {
        const parsed = hashBody.safeParse(body);
        if (!parsed.success) return fail(400, "invalid_body");
        const latest = stored.versions.at(-1)!;
        if (parsed.data.outgoing_hash !== outgoingHash(latest))
          return fail(409, "workflow_changed");
        if (this.missing(latest).length)
          return fail(409, "workflow_mailbox_missing");
        stored.allowed.set(person, {
          hash: parsed.data.outgoing_hash,
          version: latest.version,
        });
        return this.answer(stored, person);
      }
      case "share":
      case "unshare":
        if (!owner) return fail(404, "not_found");
        if (!valid(emptyBody, body)) return fail(400, "invalid_body");
        stored.shared = sub === "share";
        return this.answer(stored, person);
      case "file": {
        const latest = stored.versions.at(-1)!;
        return ok({
          name: latest.name,
          type: "text/markdown",
          text: `# ${latest.name}\n\n${latest.steps
            .map((s, i) => `${i + 1}. ${s.instruction}`)
            .join("\n")}`,
          version: latest.version,
        });
      }
      case "runs/list": {
        const parsed = runsBody.safeParse(body);
        if (!parsed.success) return fail(400, "invalid_body");
        const all = this.runs.get(`${person}|${id}`) ?? [];
        const start = parsed.data.before ? Number(parsed.data.before) : 0;
        const page = all.slice(start, start + 50);
        return ok({
          runs: page,
          before: start + 50 < all.length ? String(start + 50) : null,
        });
      }
    }
    return fail(404, "not_found");
  }

  private create(body: unknown, claim: Claim): Result {
    const parsed = createBody.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_workflow");
    const person = claim.sub;
    this.unknownPeople.delete(person);
    const seen = this.createdByRequest.get(
      `${person}|${parsed.data.request_id}`,
    );
    if (seen) {
      const first = this.workflows
        .get(seen)
        ?.answers.get(parsed.data.request_id);
      if (first) return ok(first);
    }
    const stored: Stored = {
      id: randomUUID(),
      owner: person,
      org: claim.org,
      shared: false,
      versions: [{ ...parsed.data, version: 1 }],
      on: new Map([[person, true]]),
      allowed: new Map(),
      answers: new Map(),
    };
    this.workflows.set(stored.id, stored);
    if (parsed.data.confirm) this.allow(stored, person);
    const answer = this.answer(stored, person);
    stored.answers.set(parsed.data.request_id, answer.body);
    this.createdByRequest.set(`${person}|${parsed.data.request_id}`, stored.id);
    return answer;
  }

  private edit(stored: Stored, body: unknown, claim: Claim): Result {
    const parsed = editBody.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_workflow");
    const person = claim.sub;
    if (stored.owner !== person) return fail(404, "not_found");
    const first = stored.answers.get(parsed.data.request_id);
    if (first) return ok(first);
    const latest = stored.versions.at(-1)!;
    if (parsed.data.from !== latest.version)
      return fail(409, "workflow_changed");
    const { from: _from, ...rest } = parsed.data;
    stored.versions.push({ ...rest, version: latest.version + 1 });
    if (parsed.data.confirm) this.allow(stored, person);
    const answer = this.answer(stored, person);
    stored.answers.set(parsed.data.request_id, answer.body);
    return answer;
  }

  private restore(stored: Stored, body: unknown, person: string): Result {
    const parsed = restoreBody.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_body");
    const latest = stored.versions.at(-1)!;
    if (parsed.data.from !== latest.version)
      return fail(409, "workflow_changed");
    const old = stored.versions.find((v) => v.version === parsed.data.version);
    if (!old) return fail(404, "not_found");
    stored.versions.push({
      ...old,
      version: latest.version + 1,
      request_id: randomUUID(),
    });
    if (parsed.data.confirm) this.allow(stored, person);
    return this.answer(stored, person);
  }

  private allow(stored: Stored, person: string) {
    const latest = stored.versions.at(-1)!;
    const hash = outgoingHash(latest);
    if (hash === null) return;
    stored.allowed.set(person, { hash, version: latest.version });
  }

  private canRead(stored: Stored, claim: Claim) {
    return (
      stored.owner === claim.sub || (stored.shared && stored.org === claim.org)
    );
  }

  private missing(version: Content) {
    return version.steps
      .filter((s) => s.connection_id && this.unlinked.has(s.connection_id))
      .map((s) => ({
        connection_id: s.connection_id as string,
        source: s.source as string,
      }));
  }

  private answer(stored: Stored, person: string): Result {
    return ok(this.view(stored, person));
  }

  private view(stored: Stored, person: string, version?: Content) {
    const content = version ?? stored.versions.at(-1)!;
    const hash = outgoingHash(content);
    const allowed = stored.allowed.get(person);
    const colleague = stored.owner !== person;
    const confirmed =
      hash === null
        ? true
        : !!allowed &&
          allowed.hash === hash &&
          (!colleague || allowed.version === content.version);
    const on = stored.on.get(person) ?? false;
    const { confirm: _confirm, ...rest } = content;
    const view = {
      id: stored.id,
      ...rest,
      copied_from: null,
      outgoing: hash !== null,
      outgoing_hash: hash,
      confirmed,
      state: !on ? "off" : confirmed ? "ready" : "needs_confirmation",
      missing_mailboxes: this.missing(content),
    };
    return workflowAnswer.parse(view);
  }
}

// Covers each outgoing step (id, words, action, account, to), and the match
// when `to` has sender or thread. Name, time and the other steps don't count.
function outgoingHash(version: Content) {
  const outgoing = version.steps.filter((s) =>
    (OUTGOING as readonly string[]).includes(s.do),
  );
  if (!outgoing.length) return null;
  const usesMatch = outgoing.some(
    (s) => s.to?.includes("sender") || s.to?.includes("thread"),
  );
  return createHash("sha256")
    .update(
      JSON.stringify({
        steps: outgoing.map((s) => [
          s.id,
          s.instruction,
          s.do,
          s.source ?? null,
          s.connection_id ?? null,
          s.to,
        ]),
        match:
          usesMatch && version.trigger.type === "new_item"
            ? version.trigger.match
            : null,
      }),
    )
    .digest("hex");
}

function valid(schema: z.ZodType, body: unknown) {
  return schema.safeParse(body).success;
}

function ok(body: unknown): Result {
  return { status: 200, body };
}

function fail(status: number, code: string): Result {
  return { status, body: { error: { code, message: "made up" } } };
}
