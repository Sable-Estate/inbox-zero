import { createHash, createHmac } from "node:crypto";
import { z } from "zod";

// A small stand-in for the engine's workflow routes. Every body is checked
// with strict schemas written from the engine's published contract, not from
// the app's own types: one unknown field, also inside a trigger or a step, is
// a 400, as it is on the real engine.

const text = z.string().max(2000);
const list200 = (item: z.ZodType) => z.array(item).max(200);

const trigger = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("hand") }),
  z.strictObject({
    type: z.literal("schedule"),
    days: z.array(z.number().int().min(0).max(6)).min(1),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    time_zone: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal("new_item"),
    match: z.strictObject({
      sources: list200(z.string()).optional(),
      people: list200(text).optional(),
      words: list200(text).optional(),
      tags: list200(z.string()).optional(),
      subject_id: z.string().optional(),
    }),
  }),
]);

const ACTIONS = [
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
  "send",
  "reply",
  "forward",
  "post",
  "invite",
] as const;
const SENDING = ["send", "reply", "forward", "post", "invite"];

const step = z
  .strictObject({
    id: z.string().min(1).max(100),
    do: z.enum(ACTIONS),
    instruction: text,
    to: list200(text).min(1).optional(),
    source: z.string().optional(),
    connection_id: z.string().optional(),
    subject_id: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    const needsTo = SENDING.includes(value.do);
    if (needsTo !== (value.to !== undefined))
      ctx.addIssue({ code: "custom", message: "to" });
  });

const saveBody = z
  .strictObject({
    name: z.string().min(1).max(2000),
    kind: z.enum(["rule", "workflow"]),
    trigger,
    steps: z
      .array(step)
      .min(1)
      .max(100)
      .refine((steps) => new Set(steps.map((s) => s.id)).size === steps.length),
    app: z.string().min(1).max(2000),
    request_id: z.string().min(1).max(200),
    from: z.number().int().min(1).optional(),
  })
  .strict();

export type FakeWorkflow = {
  id: string;
  version: number;
  name: string;
  kind: "rule" | "workflow";
  trigger: z.infer<typeof trigger>;
  steps: z.infer<typeof step>[];
  app: string;
  request_id: string;
  copied_from: string | null;
  outgoing: boolean;
  outgoing_hash: string | null;
  confirmed: boolean;
  state: "ready" | "off" | "needs_confirmation";
  missing_mailboxes: { connection_id: string; source: string }[];
};

export type FakeWorkflowRequest = {
  method: string;
  path: string;
  body: unknown;
  person?: string;
};

export class FakeSavedWorkflowsEngine {
  readonly serviceKey = "made-up-service-key";
  readonly claimKey = "made-up-claim-key-of-32-characters!!";
  requests: FakeWorkflowRequest[] = [];
  // workflow id -> every version, oldest first
  private readonly versions = new Map<string, FakeWorkflow[]>();
  private readonly owners = new Map<string, string>();
  private readonly sharedWith = new Map<string, Set<string>>();
  private readonly byRequest = new Map<string, FakeWorkflow>();
  private readonly known = new Set<string>();
  tags = new Map<string, { id: string; name: string; kind: string }[]>();
  // Answers this status to everything while set; 0 loses the connection.
  down: number | null = null;
  // Ids start with this, as the ids of workflows taken over from a colleague do.
  idPrefix = "wf";
  private seq = 0;

  makePersonKnown(personId: string) {
    this.known.add(personId);
  }

  addTag(personId: string, name: string, kind = "project") {
    const id = `tag-${++this.seq}`;
    this.tags.set(personId, [
      ...(this.tags.get(personId) ?? []),
      { id, name, kind },
    ]);
    return id;
  }

  share(workflowId: string, personId: string) {
    const set = this.sharedWith.get(workflowId) ?? new Set();
    set.add(personId);
    this.sharedWith.set(workflowId, set);
  }

  remove(workflowId: string) {
    this.versions.delete(workflowId);
  }

  // What the person does on the screen: presses "Allow sending".
  allowSending(workflowId: string) {
    const all = this.versions.get(workflowId);
    const latest = all?.at(-1);
    if (!latest) return;
    latest.confirmed = true;
    latest.state = "ready";
  }

  latest(workflowId: string) {
    return this.versions.get(workflowId)?.at(-1);
  }

  allVersions(workflowId: string) {
    return this.versions.get(workflowId) ?? [];
  }

  workflowIds() {
    return [...this.versions.keys()];
  }

  saveRequests() {
    return this.requests.filter((r) => r.method === "POST");
  }

  fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const claim = headers["x-user-claim"]
      ? this.verify(headers["x-user-claim"])
      : null;
    this.requests.push({
      method,
      path: url.pathname,
      body,
      person: claim?.sub,
    });
    if (this.down === 0) throw new TypeError("fetch failed");
    if (this.down) return error(this.down, "unavailable");
    if (headers.authorization !== `Bearer ${this.serviceKey}`)
      return error(401, "invalid_key");
    if (!claim) return error(401, "invalid_claim");
    return this.route(method, url.pathname, body, claim.sub);
  };

  private route(method: string, path: string, body: unknown, who: string) {
    if (method === "GET" && path === "/v1/tags")
      return ok({ tags: this.tags.get(who) ?? [] });

    if (method === "GET" && path === "/v1/workflows") {
      if (!this.known.has(who)) return error(403, "person_forbidden");
      const mine = [...this.versions.entries()]
        .filter(([id]) => this.canSee(id, who))
        .map(([, all]) => all.at(-1));
      return ok({ workflows: mine, count: mine.length });
    }
    if (method === "POST" && path === "/v1/workflows")
      return this.save(undefined, body, who);

    const match = /^\/v1\/workflows\/([^/]+)(\/versions|\/file)?$/.exec(path);
    if (!match) return error(404, "not_found");
    const id = decodeURIComponent(match[1]);
    const tail = match[2];

    if (!this.known.has(who)) return error(403, "person_forbidden");
    if (method === "POST" && !tail) return this.save(id, body, who);
    if (method !== "GET") return error(404, "not_found");

    if (tail === "/versions") {
      if (this.owners.get(id) !== who || !this.versions.has(id))
        return error(404, "not_found");
      const all = this.versions.get(id)!;
      return ok({ versions: all, count: all.length });
    }
    if (!this.canSee(id, who)) return error(404, "not_found");
    const latest = this.latest(id)!;
    if (tail === "/file")
      return ok({
        name: latest.name,
        type: "text/markdown",
        text: fileText(latest),
        version: latest.version,
      });
    return ok(latest);
  }

  private canSee(id: string, who: string) {
    if (!this.versions.has(id)) return false;
    return this.owners.get(id) === who || !!this.sharedWith.get(id)?.has(who);
  }

  private save(id: string | undefined, raw: unknown, who: string) {
    const parsed = saveBody.safeParse(raw);
    if (!parsed.success) return error(400, "invalid_body");
    const body = parsed.data;
    const requestKey = `${who}|${id ?? ""}|${body.request_id}`;
    const again = this.byRequest.get(requestKey);
    if (again) return ok(again);

    if (id) {
      if (this.owners.get(id) !== who || !this.versions.has(id))
        return error(404, "not_found");
      if (body.from === undefined) return error(400, "invalid_from");
      if (body.from !== this.latest(id)!.version)
        return error(409, "workflow_changed");
    } else if (body.from !== undefined) {
      return error(400, "invalid_from");
    }

    this.known.add(who);
    const workflowId =
      id ?? `${this.idPrefix}-${++this.seq}-${randomLetters()}`;
    const previous = id ? this.latest(id) : undefined;
    const sending = body.steps.filter((s) => SENDING.includes(s.do));
    const outgoing = sending.length > 0;
    const outgoingHash = outgoing
      ? createHash("sha256")
          .update(
            JSON.stringify(
              sending.map((s) => [
                s.id,
                s.do,
                s.to,
                s.instruction,
                s.source ?? null,
                s.connection_id ?? null,
              ]),
            ),
          )
          .digest("hex")
      : null;
    const confirmed =
      outgoing &&
      !!previous?.confirmed &&
      previous.outgoing_hash === outgoingHash;
    const next: FakeWorkflow = {
      id: workflowId,
      version: (previous?.version ?? 0) + 1,
      name: body.name,
      kind: body.kind,
      trigger: body.trigger,
      steps: body.steps,
      app: body.app,
      request_id: body.request_id,
      copied_from: null,
      outgoing,
      outgoing_hash: outgoingHash,
      confirmed,
      state: outgoing && !confirmed ? "needs_confirmation" : "ready",
      missing_mailboxes: [],
    };
    this.versions.set(workflowId, [
      ...(this.versions.get(workflowId) ?? []),
      next,
    ]);
    this.owners.set(workflowId, who);
    this.byRequest.set(requestKey, next);
    return ok(next);
  }

  private verify(token: string) {
    const [header, payload, signature] = token.split(".");
    const expected = createHmac("sha256", this.claimKey)
      .update(`${header}.${payload}`)
      .digest("base64url");
    if (signature !== expected) return null;
    return JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      sub: string;
    };
  }
}

function fileText(workflow: FakeWorkflow) {
  const definition = {
    name: workflow.name,
    version: workflow.version,
    trigger: workflow.trigger,
    steps: workflow.steps,
  };
  return `# ${workflow.name}\n\n\`\`\`json\n${JSON.stringify(definition, null, 2)}\n\`\`\`\n\n## Lessons\n\nNone yet.\n`;
}

function ok(data: unknown) {
  return new Response(JSON.stringify(data), { status: 200 });
}

function error(status: number, code: string) {
  return new Response(
    JSON.stringify({ error: { code, message: "made-up engine message" } }),
    { status },
  );
}

function randomLetters() {
  return Math.random().toString(36).slice(2, 6);
}
