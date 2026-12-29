import type {
  Workflow,
  WorkflowRun,
  WorkflowStep,
} from "@/utils/engine/workflow-types";
import { isOutgoing } from "@/utils/workflows/body";
import type { Mailbox } from "@/utils/workflows/people";

export type OutgoingLine = {
  stepId: string;
  do: WorkflowStep["do"];
  to: string[];
  // Where it leaves from: one of the person's linked mailboxes, one that is
  // not linked any more, or none named (the item's own mailbox, or a
  // colleague's workflow that uses the colleague's).
  mailbox:
    | { state: "linked"; email: string }
    | { state: "unlinked" }
    | { state: "none" };
  text: string;
};

// What the screen gets: no request id, no id of a person, and nothing of
// another person's mailboxes.
export type WorkflowView = Omit<Workflow, "request_id" | "copied_from"> & {
  mine: boolean | null;
  // A colleague's tags are not shown, so what they narrow down is said, not
  // left out.
  filtersHidden: boolean;
  outgoingLines: OutgoingLine[];
};

export type RunSummary =
  | { state: "none" }
  | { state: "running" }
  | { state: "done"; at: string }
  | { state: "needs_ok"; at: string }
  | { state: "nothing"; at: string }
  | { state: "problem"; at: string; code: string | null; uncertain: boolean };

export type RunStepView = {
  id: string;
  do: WorkflowStep["do"];
  instruction: string;
  status: string;
  code: string | null;
  // How many a Find step found; null for any other step.
  found: number | null;
};

export type RunView = {
  id: string;
  version: number;
  byHand: boolean;
  createdAt: string;
  finished: boolean;
  summary: RunSummary;
  steps: RunStepView[];
};

export function toView({
  workflow,
  mine,
  mailboxes,
}: {
  workflow: Workflow;
  mine: boolean | null;
  mailboxes: Mailbox[];
}): WorkflowView {
  const {
    request_id: _requestId,
    copied_from: _copiedFrom,
    ...rest
  } = workflow;
  const own = mine === true;
  const steps = own
    ? workflow.steps
    : workflow.steps.map(
        ({ connection_id: _c, source: _s, subject_id: _id, ...step }) => step,
      );
  const trigger = own ? workflow.trigger : withoutOwnersTags(workflow.trigger);
  return {
    ...rest,
    trigger,
    // The ids of the owner's mailboxes stay with the owner.
    missing_mailboxes: own
      ? workflow.missing_mailboxes
      : workflow.missing_mailboxes.map((m) => ({ ...m, connection_id: "" })),
    steps,
    mine,
    filtersHidden: !own && narrowsByTags(workflow.trigger),
    outgoingLines: workflow.steps
      .filter((s) => isOutgoing(s.do))
      .map((step) => ({
        stepId: step.id,
        do: step.do,
        to: step.to ?? [],
        mailbox: mailboxOf(step, mailboxes, own),
        text: step.instruction,
      })),
  };
}

// Codes of a skipped step that only mean there was nothing to work on.
const QUIET_CODES = new Set(["nothing_to_do", "not_reached", "draft_exists"]);

// The one reading of a run, for the list of workflows and for the page.
export function summarizeRun(run: WorkflowRun | undefined): RunSummary {
  if (!run) return { state: "none" };
  const bad = run.reports.find((r) => r.status === "failed");
  const uncertain = run.step_states.some((s) => s.status === "uncertain");
  if (bad || uncertain || run.step_states.some((s) => s.status === "failed"))
    return {
      state: "problem",
      at: run.created_at,
      code: bad?.code ?? null,
      uncertain: !bad && uncertain,
    };
  if (run.reports.some((r) => r.code === "needs_confirmation"))
    return { state: "needs_ok", at: run.created_at };
  if (!run.finished) return { state: "running" };
  // A step that was refused or could not go ahead is not hidden by one that
  // did something.
  const other = run.reports.find(
    (r) => r.status === "skipped" && r.code && !QUIET_CODES.has(r.code),
  );
  if (other)
    return {
      state: "problem",
      at: run.created_at,
      code: other.code ?? null,
      uncertain: false,
    };
  const didSomething = run.steps.some((step) => {
    const report = run.reports.find((r) => r.id === step.id);
    const status =
      run.step_states.find((s) => s.id === step.id)?.status ?? report?.status;
    if (status !== "done") return false;
    return !(step.do === "find" && report?.item_ids?.length === 0);
  });
  if (didSomething) return { state: "done", at: run.created_at };
  return { state: "nothing", at: run.created_at };
}

export function toRunView(run: WorkflowRun): RunView {
  return {
    id: run.id,
    version: run.version,
    byHand: run.by_hand,
    createdAt: run.created_at,
    finished: run.finished,
    summary: summarizeRun(run),
    steps: run.steps.map((step) => {
      const report = run.reports.find((r) => r.id === step.id);
      const state = run.step_states.find((s) => s.id === step.id);
      return {
        id: step.id,
        do: step.do,
        instruction: step.instruction,
        status: state?.status ?? report?.status ?? "pending",
        code: report?.code ?? null,
        found:
          step.do === "find" && report?.item_ids
            ? report.item_ids.length
            : null,
      };
    }),
  };
}

function withoutOwnersTags(trigger: Workflow["trigger"]): Workflow["trigger"] {
  if (trigger.type !== "new_item") return trigger;
  const { tags: _tags, subject_id: _subject, ...match } = trigger.match;
  return { ...trigger, match };
}

function mailboxOf(
  step: WorkflowStep,
  mailboxes: Mailbox[],
  own: boolean,
): OutgoingLine["mailbox"] {
  if (!own || !step.connection_id) return { state: "none" };
  const found = mailboxes.find((m) => m.connectionId === step.connection_id);
  return found
    ? { state: "linked", email: found.email }
    : { state: "unlinked" };
}

function narrowsByTags(trigger: Workflow["trigger"]) {
  return (
    trigger.type === "new_item" &&
    Boolean(trigger.match.tags?.length || trigger.match.subject_id)
  );
}
