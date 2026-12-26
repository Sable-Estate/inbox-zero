import type {
  WorkflowKind,
  WorkflowStepKind,
  WorkflowTrigger,
} from "@/utils/engine/workflow-types";
import {
  isAddress,
  isOutgoing,
  MAX_STEPS,
  MAX_TEXT,
  RECIPIENT_WORDS,
  type WorkflowContent,
} from "@/utils/workflows/body";
import type { DraftWorkflow } from "@/utils/workflows/draft/types";
import type { WorkflowView } from "@/utils/workflows/view";

const MAIL_SOURCES = ["gmail", "microsoft_mail"];

export type Problem =
  | { field: "name" }
  | { field: "steps" }
  | { field: "text"; stepId: string }
  | { field: "to"; stepId: string }
  | { field: "days" }
  | { field: "time" }
  | { field: "too_long" }
  | { field: "from_new_item"; stepId: string };

// Steps the person can't make yet stay in the list, as they were.
export function isKept(kind: WorkflowStepKind) {
  return kind === "post" || kind === "invite";
}

export function fromView(view: WorkflowView): DraftWorkflow {
  return {
    name: view.name,
    kind: view.kind,
    trigger: view.trigger,
    steps: view.steps.map((step) => ({ ...step })),
  };
}

export function newStepId(draft: DraftWorkflow) {
  let n = draft.steps.length + 1;
  const ids = new Set(draft.steps.map((s) => s.id));
  while (ids.has(`s${n}`)) n++;
  return `s${n}`;
}

export function problemsOf(draft: DraftWorkflow): Problem[] {
  const problems: Problem[] = [];
  if (!draft.name.trim()) problems.push({ field: "name" });
  if (draft.steps.length === 0 || draft.steps.length > MAX_STEPS)
    problems.push({ field: "steps" });
  if (draft.trigger.type === "schedule") {
    if (draft.trigger.days.length === 0) problems.push({ field: "days" });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.trigger.time))
      problems.push({ field: "time" });
  }
  for (const step of draft.steps) {
    if (!step.instruction.trim() && !isKept(step.do))
      problems.push({ field: "text", stepId: step.id });
    if (step.instruction.length > MAX_TEXT || draft.name.length > MAX_TEXT)
      problems.push({ field: "too_long" });
    if (isOutgoing(step.do)) {
      const to = step.to ?? [];
      const valid = to.length > 0 && to.every(isRecipient);
      if (!valid) problems.push({ field: "to", stepId: step.id });
      if (
        draft.trigger.type !== "new_item" &&
        to.some((t) => t === "sender" || t === "thread")
      )
        problems.push({ field: "from_new_item", stepId: step.id });
    }
  }
  return problems;
}

// A mailbox that isn't linked any more is dropped from every step. Only a step
// that sends or forwards needs one, also when it arrives without: it gets the only linked mailbox, or is
// listed in `ask` when the person has to choose.
export function settleMailboxes(
  steps: DraftWorkflow["steps"],
  mailboxes: { connectionId: string; source: string }[],
) {
  const ask: string[] = [];
  const settled = steps.map((step) => {
    const sends = step.do === "send" || step.do === "forward";
    const linked =
      step.connection_id &&
      mailboxes.some((m) => m.connectionId === step.connection_id);
    if (
      linked ||
      (!step.connection_id && !sends) ||
      (!sends && step.source && !MAIL_SOURCES.includes(step.source))
    )
      return step;
    if (sends && mailboxes.length > 1) ask.push(step.id);
    const { source: _s, connection_id: _c, ...rest } = step;
    const use = mailboxes[0];
    return sends && use
      ? { ...rest, source: use.source, connection_id: use.connectionId }
      : rest;
  });
  return { ask, steps: settled };
}

// What goes to the server: empty lists left out, days in order.
export function toContent(draft: DraftWorkflow): WorkflowContent {
  return {
    name: draft.name.trim(),
    kind: draft.kind as WorkflowKind,
    trigger: cleanTrigger(draft.trigger),
    steps: draft.steps.map((step) => ({
      id: step.id,
      do: step.do,
      instruction: step.instruction,
      ...(step.source && step.connection_id
        ? { source: step.source, connection_id: step.connection_id }
        : step.source
          ? { source: step.source }
          : {}),
      ...(step.subject_id ? { subject_id: step.subject_id } : {}),
      ...(isOutgoing(step.do) ? { to: step.to ?? [] } : {}),
    })),
  };
}

export function parseRecipients(text: string) {
  return text
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function isRecipient(value: string) {
  return (
    isAddress(value) || (RECIPIENT_WORDS as readonly string[]).includes(value)
  );
}

function cleanTrigger(trigger: WorkflowTrigger): WorkflowTrigger {
  if (trigger.type === "schedule")
    return { ...trigger, days: [...new Set(trigger.days)].sort() };
  if (trigger.type !== "new_item") return trigger;
  const match = Object.fromEntries(
    Object.entries(trigger.match).filter(([, value]) =>
      Array.isArray(value) ? value.length > 0 : Boolean(value),
    ),
  );
  return { type: "new_item", match };
}
