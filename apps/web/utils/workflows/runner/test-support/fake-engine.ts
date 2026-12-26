import { createHash } from "node:crypto";
import { EngineHttpError } from "@/utils/engine/client";
import {
  claimAnswerSchema,
  claimBodySchema,
  listAnswerSchema,
  reportAnswerSchema,
  reportBodySchema,
  startAnswerSchema,
  startBodySchema,
  workflowSchema,
} from "@/utils/workflows/runner/test-support/engine-schemas";

type Json = Record<string, unknown>;
type FakeWorkflow = Json & {
  id: string;
  version: number;
  state: "ready" | "off" | "needs_confirmation";
  confirmed: boolean;
  outgoing_hash: string | null;
  steps: Json[];
  missing_mailboxes: { connection_id: string; source: string }[];
};
type FakeRun = {
  id: string;
  workflow_id: string;
  version: number;
  outgoing_hash: string | null;
  by_hand: boolean;
  created_at: string;
  steps: Json[];
  reports: Json[];
  finished: boolean;
  status: Record<string, string>;
};
type Claim = { claimId: string; expiresAt: number; dead: boolean };

const OUTGOING = ["send", "reply", "forward", "post", "invite"];

// A stand-in for the engine: workflows per person, runs, claims that live 60
// seconds, and a hash over what the person confirmed.
export function createFakeEngine() {
  const workflows = new Map<string, Map<string, FakeWorkflow>>();
  const runs = new Map<string, { person: string; run: FakeRun }>();
  const runKeys = new Map<string, string>();
  const claims = new Map<string, Claim>();
  const calls: { call: string; person: string }[] = [];
  const hooks = {
    // Throws (or returns) before the answer of a call reaches the caller:
    // an answer that is lost after the engine has acted.
    loseAnswer: new Set<string>(),
    down: false,
  };
  let seq = 0;

  const forPerson = (person: string) => {
    const existing = workflows.get(person);
    if (existing) return existing;
    const created = new Map<string, FakeWorkflow>();
    workflows.set(person, created);
    return created;
  };
  const gate = (call: string, person: string) => {
    calls.push({ call, person });
    if (hooks.down) throw new EngineHttpError(0, "unreachable");
  };
  const lost = (call: string) => {
    if (hooks.loseAnswer.delete(call)) throw new EngineHttpError(0, "timeout");
  };
  const notFound = () => new EngineHttpError(404, "not_found");

  function hashOf(w: FakeWorkflow) {
    const outgoing = w.steps.filter((s) => OUTGOING.includes(s.do as string));
    return outgoing.length
      ? createHash("sha256").update(JSON.stringify(outgoing)).digest("hex")
      : null;
  }

  function put(person: string, workflow: Json) {
    const base = {
      version: 1,
      name: "Test workflow",
      kind: "workflow",
      trigger: { type: "hand" },
      app: "raven-elite",
      confirmed: true,
      state: "ready",
      missing_mailboxes: [],
      outgoing: null,
      outgoing_hash: null,
      ...workflow,
    } as unknown as FakeWorkflow;
    base.outgoing_hash = hashOf(base);
    workflowSchema.parse(base);
    forPerson(person).set(base.id, base);
    return base;
  }

  function view(run: FakeRun) {
    return {
      id: run.id,
      workflow_id: run.workflow_id,
      version: run.version,
      outgoing_hash: run.outgoing_hash,
      by_hand: run.by_hand,
      created_at: run.created_at,
      steps: run.steps,
      reports: run.reports,
      finished: run.finished,
      step_states: run.steps.map((s) => ({
        id: s.id as string,
        status: run.status[s.id as string] ?? "pending",
      })),
    };
  }

  function mayClaim(person: string, run: FakeRun) {
    const w = forPerson(person).get(run.workflow_id);
    if (!w) return false;
    if (!w.confirmed || w.outgoing_hash !== run.outgoing_hash) return false;
    if (w.missing_mailboxes.length) return false;
    return run.by_hand || w.state === "ready";
  }

  const api = {
    listWorkflows: async (subject: { personId: string }) => {
      gate("list", subject.personId);
      const workflowsList = [...forPerson(subject.personId).values()];
      const answer = listAnswerSchema.parse({
        workflows: workflowsList,
        count: workflowsList.length,
      });
      lost("list");
      return answer;
    },
    readWorkflow: async (subject: { personId: string }, id: string) => {
      gate("read", subject.personId);
      const w = forPerson(subject.personId).get(id);
      if (!w) throw notFound();
      return workflowSchema.parse(w);
    },
    startWorkflowRun: async (
      subject: { personId: string },
      id: string,
      rawBody: unknown,
    ) => {
      gate("start", subject.personId);
      const body = startBodySchema.parse(rawBody);
      const w = forPerson(subject.personId).get(id);
      if (!w) throw notFound();
      const key = `${subject.personId}:${id}:${body.run_key}`;
      const existing = runKeys.get(key);
      if (existing !== undefined) {
        const found = runs.get(existing);
        const answer = startAnswerSchema.parse({
          go: false,
          repeated: true,
          run_id: found?.run.id ?? null,
          may_send: false,
          ...(found && { run: view(found.run), steps: found.run.steps }),
        });
        lost("start");
        return answer;
      }
      if (w.state !== "ready" && !body.by_hand) {
        return startAnswerSchema.parse({
          go: false,
          repeated: false,
          run_id: null,
          may_send: false,
          status: w.state,
        });
      }
      const run: FakeRun = {
        id: `run-${++seq}`,
        workflow_id: id,
        version: w.version,
        outgoing_hash: w.outgoing_hash,
        by_hand: body.by_hand ?? false,
        created_at: new Date().toISOString(),
        steps: structuredClone(w.steps),
        reports: [],
        finished: false,
        status: {},
      };
      runs.set(run.id, { person: subject.personId, run });
      runKeys.set(key, run.id);
      const answer = startAnswerSchema.parse({
        go: true,
        repeated: false,
        run_id: run.id,
        version: run.version,
        steps: run.steps,
        may_send: false,
        run: view(run),
      });
      lost("start");
      return answer;
    },
    claimWorkflowStep: async (
      subject: { personId: string },
      runId: string,
      stepId: string,
      claimId: string,
    ) => {
      gate("claim", subject.personId);
      claimBodySchema.parse({ claim_id: claimId });
      const found = runs.get(runId);
      if (!found || found.person !== subject.personId) throw notFound();
      if (!forPerson(subject.personId).has(found.run.workflow_id)) {
        throw notFound();
      }
      const step = found.run.steps.find((s) => s.id === stepId);
      if (!step || !OUTGOING.includes(step.do as string)) {
        throw new EngineHttpError(400, "not_outgoing");
      }
      const base = { run_id: runId, step_id: stepId, claim_id: claimId };
      const key = `${runId}:${stepId}`;
      const current = claims.get(key);
      let answer: Json;
      if (found.run.status[stepId] === "done") {
        answer = {
          ...base,
          expires_at: new Date().toISOString(),
          status: "done",
          may_send: false,
        };
      } else if (!mayClaim(subject.personId, found.run)) {
        answer = {
          ...base,
          expires_at: new Date().toISOString(),
          status: "pending",
          may_send: false,
        };
      } else if (current && (current.dead || current.claimId !== claimId)) {
        answer = {
          ...base,
          expires_at: new Date(current.expiresAt).toISOString(),
          status: "uncertain",
          may_send: false,
        };
      } else if (current && Date.now() >= current.expiresAt) {
        current.dead = true;
        found.run.status[stepId] = "uncertain";
        answer = {
          ...base,
          expires_at: new Date(current.expiresAt).toISOString(),
          status: "uncertain",
          may_send: false,
        };
      } else {
        const claim = current ?? {
          claimId,
          expiresAt: Date.now() + 60_000,
          dead: false,
        };
        claims.set(key, claim);
        found.run.status[stepId] = "claimed";
        answer = {
          ...base,
          expires_at: new Date(claim.expiresAt).toISOString(),
          status: "claimed",
          may_send: true,
        };
      }
      const parsed = claimAnswerSchema.parse(answer);
      lost("claim");
      return parsed;
    },
    reportWorkflowRun: async (
      subject: { personId: string },
      runId: string,
      rawBody: unknown,
    ) => {
      gate("report", subject.personId);
      const body = reportBodySchema.parse(rawBody);
      const found = runs.get(runId);
      if (!found || found.person !== subject.personId) throw notFound();
      if (!forPerson(subject.personId).has(found.run.workflow_id)) {
        throw notFound();
      }
      const run = found.run;
      if (run.finished) throw new EngineHttpError(409, "run_finished");
      for (const report of body.steps) {
        if (!run.steps.some((s) => s.id === report.id)) {
          throw new EngineHttpError(400, "unknown_step");
        }
        if (run.status[report.id] === "done") {
          throw new EngineHttpError(409, "step_done");
        }
        run.status[report.id] = report.status;
        run.reports = run.reports.filter((r) => r.id !== report.id);
        run.reports.push(report);
      }
      if (body.finished) run.finished = true;
      const answer = reportAnswerSchema.parse({
        run: view(run),
        may_send: false,
      });
      lost("report");
      return answer;
    },
  };

  return {
    api,
    hooks,
    calls,
    put,
    workflow: (person: string, id: string) => forPerson(person).get(id),
    remove: (person: string, id: string) => forPerson(person).delete(id),
    // Changing what is sent changes the hash, so the old confirmation is void.
    edit: (person: string, id: string, patch: Json) => {
      const w = forPerson(person).get(id);
      if (!w) throw notFound();
      Object.assign(w, patch);
      w.version += 1;
      w.outgoing_hash = hashOf(w);
      w.confirmed = false;
      w.state = "needs_confirmation";
    },
    confirm: (person: string, id: string) => {
      const w = forPerson(person).get(id);
      if (!w) throw notFound();
      w.confirmed = true;
      w.state = "ready";
    },
    runsOf: (person: string) =>
      [...runs.values()].filter((r) => r.person === person).map((r) => r.run),
    count: (call: string) => calls.filter((c) => c.call === call).length,
  };
}

export type FakeEngine = ReturnType<typeof createFakeEngine>;
