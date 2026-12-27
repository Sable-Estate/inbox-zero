import { z } from "zod";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";

const itemRef = z.object({
  connectionId: z.string(),
  itemId: z.string(),
  kind: z.string(),
  source: z.string(),
  threadId: z.string().optional(),
  title: z.string().optional(),
  date: z.string().optional(),
  people: z.array(z.string()).optional(),
});
export type ItemRef = z.infer<typeof itemRef>;

const stepSchema = z.object({
  id: z.string(),
  do: z.enum([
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
  ]),
  instruction: z.string(),
  source: z.string().optional(),
  connection_id: z.string().optional(),
  subject_id: z.string().optional(),
  to: z.array(z.string()).optional(),
});

const reportSchema = z.object({
  id: z.string(),
  status: z.enum(["done", "skipped", "failed"]),
  code: z.string().optional(),
  item_ids: z.array(z.string()).optional(),
  output_ids: z.array(z.string()).optional(),
  delivered: z.boolean().default(false),
});
export type StoredReport = z.infer<typeof reportSchema>;

// The letter exactly as it will leave: a repeat sends this, never a new text.
const letterSchema = z.object({
  kind: z.enum(["send", "reply", "forward"]),
  emailAccountId: z.string(),
  provider: z.string(),
  threadId: z.string().nullable(),
  messageIds: z.array(z.string()),
  recipients: z.array(z.string()),
  email: scheduleEmailBody.shape.email,
  // A draft made only to carry a forward; deleted if the forward is not sent.
  forwardDraftId: z.string().optional(),
  conversationKey: z.string().nullable(),
});
export type SavedLetter = z.infer<typeof letterSchema>;

const context = z.object({
  steps: z.array(stepSchema),
  outgoingHash: z.string().nullable(),
  trigger: itemRef.nullable(),
  items: z.array(itemRef),
  // Texts between steps; erased when the run finishes.
  texts: z.record(z.string(), z.string()),
  draft: z
    .object({
      subject: z.string(),
      text: z.string(),
      draftId: z.string().optional(),
    })
    .nullable(),
  // The last text that no step has taken yet. When the run ends with it still
  // here, it is saved as the result of the run.
  pending: z
    .object({
      stepId: z.string(),
      subject: z.string().optional(),
      text: z.string(),
    })
    .nullable()
    .optional(),
  cursor: z.number().int().min(0),
  reports: z.array(reportSchema),
  started: z.array(z.string()),
  modelCalls: z.number().int().min(0),
  letters: z.number().int().min(0).default(0),
  // Conversations this run has answered, for the one-answer-a-day rule.
  answered: z.array(z.string()).default([]),
});
export type RunContext = z.infer<typeof context>;

const sendProgress = z.object({
  stepId: z.string(),
  id: z.string(),
  letter: letterSchema,
  // The text the Send step wrote itself, kept as the result if the letter
  // does not leave.
  written: z.object({ subject: z.string(), text: z.string() }).optional(),
  stage: z.enum(["saved", "held"]),
  waitUntil: z.string().nullable(),
  // When the letter was saved; runs that wait for the same conversation give
  // way to the earlier one. Missing in a state written before.
  savedAt: z.string().optional(),
});
export type SendProgress = z.infer<typeof sendProgress>;

export const runStateSchema = z.discriminatedUnion("phase", [
  z.object({
    phase: z.literal("starting"),
    // Set when the run is to be started and skipped at once.
    skip: z.string().nullable().default(null),
  }),
  z.object({ phase: z.literal("running"), ctx: context }),
  z.object({
    phase: z.literal("sending"),
    ctx: context,
    send: sendProgress,
  }),
  // Every step is accounted for; the last reports are still to be taken.
  z.object({
    phase: z.literal("ending"),
    ctx: context,
    notice: z.string().nullable(),
  }),
  z.object({
    phase: z.literal("done"),
    counts: z.object({
      letters: z.number(),
      modelCalls: z.number(),
      answered: z.array(z.string()),
    }),
  }),
]);
export type RunState = z.infer<typeof runStateSchema>;

export type StepOutcome = {
  report: Omit<StoredReport, "id" | "delivered"> | null;
  patch?: Partial<Pick<RunContext, "items" | "texts" | "draft">>;
  addTexts?: Record<string, string>;
  modelCalls?: number;
};

export type RunEvent =
  | {
      type: "started";
      ctx: Pick<RunContext, "steps" | "outgoingHash" | "trigger"> & {
        items?: ItemRef[];
      };
    }
  | { type: "step_started"; stepId: string }
  | { type: "step_done"; outcome: StepOutcome }
  | { type: "send_saved"; send: Omit<SendProgress, "stage" | "waitUntil"> }
  | {
      type: "send_stage";
      stage: SendProgress["stage"];
      waitUntil: string | null;
    }
  | {
      type: "send_settled";
      report: Omit<StoredReport, "id" | "delivered"> | null;
      ends: boolean;
      notice: string | null;
    }
  // The code goes on the step named, else on the step the run is at.
  | {
      type: "end";
      code: string | null;
      stepId?: string;
      notice: string | null;
    }
  | { type: "skip_all"; code: string }
  // The engine has taken every report so far; they are not sent again.
  | { type: "reports_sent" }
  // The text nobody took was saved as the result, or could not be.
  | { type: "result_settled"; stepId: string; saved: boolean }
  | { type: "reports_delivered" };

// The only place a run changes state. A move that does not fit throws.
// Mail texts and drafts are kept only while the steps need them: a run that
// goes to ending keeps none.
export function transition(state: RunState, event: RunEvent): RunState {
  const next = move(state, event);
  return next.phase === "ending"
    ? { ...next, ctx: { ...next.ctx, texts: {}, draft: null } }
    : next;
}

function move(state: RunState, event: RunEvent): RunState {
  switch (event.type) {
    case "started": {
      if (state.phase !== "starting") break;
      return {
        phase: "running",
        ctx: {
          ...event.ctx,
          items:
            event.ctx.items ?? (event.ctx.trigger ? [event.ctx.trigger] : []),
          texts: {},
          draft: null,
          cursor: 0,
          reports: [],
          started: [],
          modelCalls: 0,
          letters: 0,
          answered: [],
        },
      };
    }
    case "step_started": {
      if (state.phase !== "running") break;
      return {
        ...state,
        ctx: { ...state.ctx, started: [...state.ctx.started, event.stepId] },
      };
    }
    case "step_done": {
      if (state.phase !== "running") break;
      const step = state.ctx.steps[state.ctx.cursor];
      if (!step) break;
      const { outcome } = event;
      const ctx: RunContext = {
        ...state.ctx,
        ...outcome.patch,
        texts: { ...state.ctx.texts, ...outcome.addTexts },
        pending: pendingAfter(state.ctx, step, outcome),
        cursor: state.ctx.cursor + 1,
        modelCalls: state.ctx.modelCalls + (outcome.modelCalls ?? 0),
        reports: outcome.report
          ? [
              ...state.ctx.reports,
              { id: step.id, ...outcome.report, delivered: false },
            ]
          : state.ctx.reports,
      };
      return ctx.cursor >= ctx.steps.length
        ? { phase: "ending", ctx, notice: null }
        : {
            phase: "running",
            ctx: outcome.report?.output_ids?.length
              ? withoutUnneededText(ctx)
              : ctx,
          };
    }
    case "result_settled": {
      if (state.phase !== "ending") break;
      const reports =
        event.saved || state.ctx.pending?.stepId !== event.stepId
          ? state.ctx.reports
          : [
              ...state.ctx.reports.filter((r) => r.id !== event.stepId),
              {
                id: event.stepId,
                status: "failed" as const,
                code: "result_not_saved",
                delivered: false,
              },
            ];
      return { ...state, ctx: { ...state.ctx, pending: null, reports } };
    }
    case "send_saved": {
      if (state.phase !== "running") break;
      return {
        phase: "sending",
        ctx: state.ctx,
        send: { ...event.send, stage: "saved", waitUntil: null },
      };
    }
    case "send_stage": {
      if (state.phase !== "sending") break;
      return {
        ...state,
        send: { ...state.send, stage: event.stage, waitUntil: event.waitUntil },
      };
    }
    case "send_settled": {
      if (state.phase !== "sending") break;
      const sentText = state.ctx.draft?.text ?? state.send.written?.text;
      const ctx: RunContext = {
        ...countLetter(state.ctx, state.send, event.report),
        pending: letterLeft(event.report)
          ? null
          : state.send.written
            ? { stepId: state.send.stepId, ...state.send.written }
            : state.ctx.pending,
        // The text that was sent stays for a step after it, as an earlier text.
        texts: sentText
          ? { ...state.ctx.texts, [state.send.stepId]: sentText }
          : state.ctx.texts,
        cursor: state.ctx.cursor + 1,
        reports: event.report
          ? [
              ...state.ctx.reports,
              {
                id: state.send.stepId,
                ...event.report,
                delivered: false,
              },
            ]
          : state.ctx.reports,
        draft: null,
      };
      if (event.ends || ctx.cursor >= ctx.steps.length) {
        return {
          phase: "ending",
          ctx: skipRest(ctx, event.ends),
          notice: event.notice,
        };
      }
      return { phase: "running", ctx };
    }
    case "end": {
      if (state.phase !== "running") break;
      const ctx = event.code
        ? {
            ...state.ctx,
            reports: [
              ...state.ctx.reports,
              {
                id: event.stepId ?? state.ctx.steps[state.ctx.cursor]?.id ?? "",
                status: "skipped" as const,
                code: event.code,
                delivered: false,
              },
            ].filter((r) => r.id),
            cursor: state.ctx.cursor + 1,
          }
        : state.ctx;
      return {
        phase: "ending",
        ctx: skipRest(ctx, true),
        notice: event.notice,
      };
    }
    case "skip_all": {
      if (state.phase !== "running") break;
      return {
        phase: "ending",
        ctx: {
          ...state.ctx,
          cursor: state.ctx.steps.length,
          reports: state.ctx.steps.map((step) => ({
            id: step.id,
            status: "skipped" as const,
            code: event.code,
            delivered: false,
          })),
        },
        notice: null,
      };
    }
    case "reports_sent": {
      if (
        state.phase !== "running" &&
        state.phase !== "sending" &&
        state.phase !== "ending"
      ) {
        break;
      }
      return {
        ...state,
        ctx: {
          ...state.ctx,
          reports: state.ctx.reports.map((r) => ({ ...r, delivered: true })),
        },
      };
    }
    case "reports_delivered": {
      if (state.phase !== "ending") break;
      return {
        phase: "done",
        counts: {
          letters: state.ctx.letters,
          modelCalls: state.ctx.modelCalls,
          answered: state.ctx.answered,
        },
      };
    }
  }
  throw new Error(`state ${state.phase} cannot take ${event.type}`);
}

export function letterLeft(report: { status: string; code?: string } | null) {
  return (
    report?.status === "done" ||
    (report?.status === "failed" && report.code === "check_sent")
  );
}

// A letter counts, and its conversation counts as answered, when it left or
// may have left; an undone, refused or failed letter counts for nothing.
export function countLetter(
  ctx: RunContext,
  send: SendProgress,
  report: { status: string; code?: string } | null,
): RunContext {
  if (!letterLeft(report)) return ctx;
  const key = send.letter.conversationKey;
  return {
    ...ctx,
    letters: ctx.letters + 1,
    answered: key ? [...ctx.answered, key] : ctx.answered,
  };
}

// Every step that was not reached is reported skipped.
function skipRest(ctx: RunContext, ends: boolean): RunContext {
  if (!ends) return ctx;
  const reported = new Set(ctx.reports.map((r) => r.id));
  const rest = ctx.steps
    .filter((s) => !reported.has(s.id))
    .map((s) => ({
      id: s.id,
      status: "skipped" as const,
      code: "not_reached",
      delivered: false,
    }));
  return {
    ...ctx,
    cursor: ctx.steps.length,
    reports: [...ctx.reports, ...rest],
  };
}

// Steps that read the texts of the steps before them.
const TEXT_READERS = new Set([
  "ask",
  "draft",
  "save_output",
  "notify_me",
  "create_event",
  "send",
  "reply",
  "forward",
]);

function withoutUnneededText(ctx: RunContext): RunContext {
  const needed = ctx.steps
    .slice(ctx.cursor)
    .some((s) => TEXT_READERS.has(s.do));
  return needed ? ctx : { ...ctx, texts: {}, draft: null };
}

const TEXT_TAKERS = new Set(["save_output", "notify_me", "create_event"]);

function pendingAfter(
  ctx: RunContext,
  step: RunContext["steps"][number],
  outcome: StepOutcome,
): RunContext["pending"] {
  if (TEXT_TAKERS.has(step.do) && outcome.report?.status === "done") {
    return null;
  }
  const draft = outcome.patch?.draft;
  if (draft) {
    const placed = draft.draftId || outcome.report?.output_ids?.length;
    // A text placed by this step was written from the earlier one.
    return placed
      ? null
      : { stepId: step.id, subject: draft.subject, text: draft.text };
  }
  const asked = Object.values(outcome.addTexts ?? {}).at(-1);
  return asked ? { stepId: step.id, text: asked } : ctx.pending;
}
