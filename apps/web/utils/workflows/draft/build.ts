import type {
  WorkflowStepKind,
  WorkflowTrigger,
} from "@/utils/engine/workflow-types";
import {
  isAddress,
  isOutgoing,
  MAX_STEPS,
  MAX_TEXT,
} from "@/utils/workflows/body";
import { type DraftAnswer, WEEKDAYS } from "@/utils/workflows/draft/schema";
import type { DraftStep, DraftWorkflow } from "@/utils/workflows/draft/types";
import type { Mailbox } from "@/utils/workflows/people";

export type DraftContext = {
  mailboxes: Mailbox[];
  tags: { id: string; name: string }[];
  sources: string[];
  // The text recipients may come from, besides me, sender and thread: what
  // the person wrote, or what the rule itself says.
  ownWords: string[];
  // From an output only "me" may be kept.
  onlyMe?: boolean;
  kind?: "rule" | "workflow";
  timeZone: string;
};

const DEFAULT_TIME = "08:00";

export function buildDraft(
  answer: DraftAnswer,
  context: DraftContext,
): DraftWorkflow {
  const trigger = buildTrigger(answer, context);
  const steps = answer.steps
    .slice(0, MAX_STEPS)
    .map((step, index): DraftStep => {
      const id = `s${index + 1}`;
      const base = { id, do: step.do, instruction: cut(step.instruction) };
      if (!isOutgoing(step.do)) return base;
      const to = keepRecipients(step.to, step.do, trigger, context);
      if (step.do === "reply") return { ...base, to };
      const mailbox = context.mailboxes[0];
      return {
        ...base,
        to,
        ...(mailbox && {
          source: mailbox.source,
          connection_id: mailbox.connectionId,
        }),
      };
    });
  return {
    name: cut(answer.name.trim() || answer.steps[0]?.instruction || "", 200),
    kind: context.kind ?? "workflow",
    trigger,
    steps,
  };
}

// The model is down or not allowed: the person's own words are the step.
export function buildFallback(
  words: string,
  context: Pick<DraftContext, "kind">,
): DraftWorkflow {
  const text = words.trim();
  return {
    name: cut(text.split("\n")[0], 60),
    kind: context.kind ?? "workflow",
    trigger: { type: "hand" },
    steps: [{ id: "s1", do: "draft", instruction: cut(text) }],
  };
}

function buildTrigger(
  answer: DraftAnswer,
  context: DraftContext,
): WorkflowTrigger {
  if (answer.start === "schedule") {
    const days = [
      ...new Set(
        answer.weekdays
          .map((day) => WEEKDAYS.indexOf(day))
          .filter((day) => day >= 0),
      ),
    ].sort();
    return {
      type: "schedule",
      days: days.length ? days : [0, 1, 2, 3, 4, 5, 6],
      time: /^([01]\d|2[0-3]):[0-5]\d$/.test(answer.time)
        ? answer.time
        : DEFAULT_TIME,
      time_zone: context.timeZone,
    };
  }
  if (answer.start === "new_item") {
    const tags = answer.tags.flatMap((name) => {
      const found = context.tags.find(
        (tag) => tag.name.toLowerCase() === name.trim().toLowerCase(),
      );
      return found ? [found.id] : [];
    });
    const people = nonEmpty(answer.from_people);
    const words = nonEmpty(answer.words);
    const sources = answer.apps.filter((app) => context.sources.includes(app));
    const match = {
      ...(sources.length && { sources }),
      ...(people.length && { people }),
      ...(words.length && { words }),
      ...(tags.length && { tags: [...new Set(tags)] }),
    };
    return { type: "new_item", match };
  }
  return { type: "hand" };
}

// Addresses only if they stand in the person's own words (or the rule's own
// to, cc and bcc); me, sender and thread are kept, from an output only me.
function keepRecipients(
  candidates: string[],
  kind: WorkflowStepKind,
  trigger: WorkflowTrigger,
  context: DraftContext,
) {
  const own = new Set(
    addressesIn(...context.ownWords).map((a) => a.toLowerCase()),
  );
  const kept = candidates.flatMap((raw) => {
    const value = raw.trim().replace(/^<|>$/g, "");
    if (value === "me") return ["me"];
    if (context.onlyMe) return [];
    if (value === "sender" || value === "thread")
      return trigger.type === "new_item" ? [value] : [];
    return isAddress(value) && own.has(value.toLowerCase())
      ? [value.toLowerCase()]
      : [];
  });
  const unique = [...new Set(kept)];
  return kind === "reply"
    ? unique.filter((to) => to === "sender" || to === "thread")
    : unique;
}

// The addresses written in a text, for the rule's own to, cc and bcc.
export function addressesIn(...fields: (string | null | undefined)[]) {
  return fields.flatMap((field) =>
    (field ?? "")
      .split(/[\s,;]+/)
      .map((part) => part.replace(/^[<("']+|[>)"'.,;:!?]+$/g, ""))
      .filter(isAddress),
  );
}

function cut(value: string, max = MAX_TEXT) {
  return value.length > max ? value.slice(0, max) : value;
}

function nonEmpty(values: string[]) {
  return values.map((value) => cut(value.trim())).filter(Boolean);
}
