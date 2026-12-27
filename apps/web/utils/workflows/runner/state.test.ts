import { describe, expect, it } from "vitest";
import {
  type RunEvent,
  type RunState,
  runStateSchema,
  transition,
} from "@/utils/workflows/runner/state";

const trigger = {
  connectionId: "c1",
  itemId: "i1",
  kind: "mail",
  source: "gmail",
};
const steps = [
  { id: "s1", do: "ask" as const, instruction: "summarise" },
  { id: "s2", do: "reply" as const, instruction: "answer", to: ["sender"] },
  { id: "s3", do: "tag" as const, instruction: "tag it" },
];
const letter = {
  kind: "reply" as const,
  emailAccountId: "a1",
  provider: "google",
  threadId: "t1",
  messageIds: ["m1"],
  recipients: ["a@example.com"],
  email: { to: "a@example.com", subject: "Re: x", messageHtml: "<p>x</p>" },
  conversationKey: "a1:t1",
} as never;

function running(): RunState {
  return transition(
    { phase: "starting", skip: null },
    { type: "started", ctx: { steps, outgoingHash: "h", trigger } },
  );
}

function sending(): RunState {
  return transition(
    transition(running(), {
      type: "step_done",
      outcome: { report: { status: "done" }, addTexts: { s1: "text" } },
    }),
    { type: "send_saved", send: { stepId: "s2", id: "id2", letter } },
  );
}

describe("run state", () => {
  it("starts with the trigger item as the items of the run", () => {
    const s = running();
    expect(s.phase).toBe("running");
    if (s.phase !== "running") return;
    expect(s.ctx.items).toEqual([trigger]);
    expect(s.ctx.cursor).toBe(0);
    expect(s.ctx.letters).toBe(0);
  });

  it("starts without items when there is no trigger item", () => {
    const s = transition(
      { phase: "starting", skip: null },
      { type: "started", ctx: { steps, outgoingHash: null, trigger: null } },
    );
    expect(s.phase === "running" && s.ctx.items).toEqual([]);
  });

  it("records a started step", () => {
    const s = transition(running(), { type: "step_started", stepId: "s1" });
    expect(s.phase === "running" && s.ctx.started).toEqual(["s1"]);
  });

  it("moves the cursor, keeps texts and counts model calls on step_done", () => {
    const s = transition(running(), {
      type: "step_done",
      outcome: {
        report: { status: "done", item_ids: ["i1"] },
        addTexts: { s1: "a" },
        modelCalls: 2,
        patch: { items: [] },
      },
    });
    if (s.phase !== "running") throw new Error("not running");
    expect(s.ctx.cursor).toBe(1);
    expect(s.ctx.texts).toEqual({ s1: "a" });
    expect(s.ctx.modelCalls).toBe(2);
    expect(s.ctx.items).toEqual([]);
    expect(s.ctx.reports).toEqual([
      { id: "s1", status: "done", item_ids: ["i1"], delivered: false },
    ]);
  });

  it("adds no report when the outcome has none", () => {
    const s = transition(running(), {
      type: "step_done",
      outcome: { report: null },
    });
    expect(s.phase === "running" && s.ctx.reports).toEqual([]);
  });

  it("lets no mail text, draft or letter stay in the state once the run is ending", () => {
    const withText = transition(running(), {
      type: "step_done",
      outcome: {
        report: { status: "done" },
        addTexts: { s1: "Secret summary" },
        patch: { draft: { subject: "Secret", text: "Secret body" } },
      },
    });
    const ended = [
      transition(withText, { type: "end", code: "gave_up", notice: null }),
      transition(withText, { type: "skip_all", code: "too_late" }),
      transition(
        transition(withText, {
          type: "send_saved",
          send: { stepId: "s2", id: "id2", letter },
        }),
        { type: "send_settled", report: null, ends: true, notice: null },
      ),
    ];
    for (const s of ended) {
      expect(s.phase).toBe("ending");
      // Only the text nobody took waits to be saved as the run's result.
      const { pending: _pending, ...rest } = (s as { ctx: object }).ctx as {
        pending?: unknown;
      };
      expect(JSON.stringify(rest)).not.toContain("Secret");
      expect(JSON.stringify(rest)).not.toContain("a@example.com");
    }
    let last = withText;
    for (const _rest of steps.slice(1)) {
      last = transition(last, {
        type: "step_done",
        outcome: { report: { status: "done" } },
      });
    }
    expect(
      JSON.stringify(
        last.phase === "ending" ? { ...last.ctx, pending: null } : last,
      ),
    ).not.toContain("Secret");
  });

  it("goes to ending after the last step", () => {
    let s = running();
    for (const _step of steps) {
      s = transition(s, {
        type: "step_done",
        outcome: { report: { status: "done" } },
      });
    }
    expect(s.phase).toBe("ending");
    expect(s.phase === "ending" && s.ctx.reports).toHaveLength(3);
  });

  it("counts no letter and no conversation while the letter is only saved", () => {
    const s = sending();
    if (s.phase !== "sending") throw new Error("not sending");
    expect(s.ctx.letters).toBe(0);
    expect(s.ctx.answered).toEqual([]);
    expect(s.send).toMatchObject({ stage: "saved", waitUntil: null });
  });

  it.each([
    [{ status: "done" as const }, 1],
    [{ status: "failed" as const, code: "check_sent" }, 1],
    [{ status: "skipped" as const, code: "undone" }, 0],
    [{ status: "skipped" as const, code: "answered_already" }, 0],
    [{ status: "failed" as const, code: "not_sent" }, 0],
    [{ status: "failed" as const, code: "recipients_changed" }, 0],
    [{ status: "failed" as const, code: "sign_in_needed" }, 0],
  ])("counts a letter that settles as %j: %i", (report, count) => {
    const s = transition(sending(), {
      type: "send_settled",
      report,
      ends: false,
      notice: null,
    });
    if (s.phase === "done") throw new Error("done");
    const ctx = "ctx" in s ? s.ctx : null;
    expect(ctx?.letters).toBe(count);
    expect(ctx?.answered).toEqual(count ? ["a1:t1"] : []);
  });

  it("keeps the saved letter through the stages", () => {
    const s = transition(sending(), {
      type: "send_stage",
      stage: "held",
      waitUntil: "2026-12-26T10:00:10.000Z",
    });
    expect(s.phase === "sending" && s.send).toMatchObject({
      stage: "held",
      id: "id2",
      waitUntil: "2026-12-26T10:00:10.000Z",
    });
  });

  it("goes on after a letter that left", () => {
    const s = transition(sending(), {
      type: "send_settled",
      report: { status: "done" },
      ends: false,
      notice: null,
    });
    if (s.phase !== "running") throw new Error("not running");
    expect(s.ctx.cursor).toBe(2);
    expect(s.ctx.draft).toBeNull();
    expect(s.ctx.reports.map((r) => r.id)).toEqual(["s1", "s2"]);
  });

  it("reports every later step not_reached when a letter ends the run", () => {
    const s = transition(sending(), {
      type: "send_settled",
      report: { status: "failed", code: "not_sent" },
      ends: true,
      notice: "sign_in",
    });
    if (s.phase !== "ending") throw new Error("not ending");
    expect(s.notice).toBe("sign_in");
    expect(s.ctx.reports.map((r) => [r.id, r.code])).toEqual([
      ["s1", undefined],
      ["s2", "not_sent"],
      ["s3", "not_reached"],
    ]);
  });

  it("ends the run when the settled letter was the last step", () => {
    const s = transition(
      {
        ...(sending() as Extract<RunState, { phase: "sending" }>),
        ctx: {
          ...(sending() as Extract<RunState, { phase: "sending" }>).ctx,
          cursor: 2,
        },
      },
      { type: "send_settled", report: null, ends: false, notice: null },
    );
    expect(s.phase).toBe("ending");
  });

  it("ends with a code for the current step and the rest not_reached", () => {
    const s = transition(running(), {
      type: "end",
      code: "no_ai_access",
      notice: null,
    });
    if (s.phase !== "ending") throw new Error("not ending");
    expect(s.ctx.reports.map((r) => [r.id, r.code])).toEqual([
      ["s1", "no_ai_access"],
      ["s2", "not_reached"],
      ["s3", "not_reached"],
    ]);
  });

  it("keeps the text that was sent as an earlier text for a step after it", () => {
    const withDraft = transition(
      transition(running(), {
        type: "step_done",
        outcome: {
          report: { status: "done" },
          patch: { draft: { subject: "S", text: "Written" } },
        },
      }),
      { type: "send_saved", send: { stepId: "s2", id: "id2", letter } },
    );
    const s = transition(withDraft, {
      type: "send_settled",
      report: { status: "done" },
      ends: false,
      notice: null,
    });
    if (s.phase !== "running") throw new Error("not running");
    expect(s.ctx.draft).toBeNull();
    expect(Object.values(s.ctx.texts)).toContain("Written");
  });

  it("puts the code on the step it names, the others are not reached", () => {
    const s = transition(running(), {
      type: "end",
      code: "needs_confirmation",
      stepId: "s2",
      notice: null,
    });
    if (s.phase !== "ending") throw new Error("not ending");
    expect(s.ctx.reports.map((r) => [r.id, r.code])).toEqual([
      ["s2", "needs_confirmation"],
      ["s1", "not_reached"],
      ["s3", "not_reached"],
    ]);
  });

  it("ends without a code: every step left is not_reached", () => {
    const s = transition(running(), { type: "end", code: null, notice: "n" });
    if (s.phase !== "ending") throw new Error("not ending");
    expect(s.ctx.reports.every((r) => r.code === "not_reached")).toBe(true);
    expect(s.ctx.reports).toHaveLength(3);
    expect(s.notice).toBe("n");
  });

  it("skips every step with one code", () => {
    const s = transition(running(), { type: "skip_all", code: "too_late" });
    if (s.phase !== "ending") throw new Error("not ending");
    expect(s.ctx.reports.map((r) => [r.status, r.code])).toEqual([
      ["skipped", "too_late"],
      ["skipped", "too_late"],
      ["skipped", "too_late"],
    ]);
  });

  it("erases the texts when the reports are delivered", () => {
    let s = transition(running(), {
      type: "step_done",
      outcome: { report: null, addTexts: { s1: "private text" } },
    });
    s = transition(s, { type: "end", code: null, notice: null });
    const done = transition(s, { type: "reports_delivered" });
    expect(done.phase).toBe("done");
    expect(JSON.stringify(done)).not.toContain("private text");
  });

  it("marks every report taken, so none is sent twice", () => {
    const s = transition(
      transition(running(), {
        type: "step_done",
        outcome: { report: { status: "done" } },
      }),
      { type: "reports_sent" },
    );
    expect(
      s.phase === "running" && s.ctx.reports.map((r) => r.delivered),
    ).toEqual([true]);
  });

  it("keeps the counts of letters and model calls in done", () => {
    let s = transition(sending(), {
      type: "send_settled",
      report: { status: "done" },
      ends: true,
      notice: null,
    });
    s = transition(s, { type: "reports_delivered" });
    expect(s).toEqual({
      phase: "done",
      counts: { letters: 1, modelCalls: 0, answered: ["a1:t1"] },
    });
  });

  const events: RunEvent[] = [
    { type: "started", ctx: { steps, outgoingHash: null, trigger: null } },
    { type: "step_started", stepId: "s1" },
    { type: "step_done", outcome: { report: null } },
    { type: "send_saved", send: { stepId: "s2", id: "x", letter } },
    { type: "send_stage", stage: "held", waitUntil: null },
    { type: "send_settled", report: null, ends: false, notice: null },
    { type: "end", code: null, notice: null },
    { type: "skip_all", code: "x" },
    { type: "reports_sent" },
    { type: "reports_delivered" },
  ];
  const states: Record<string, RunState> = {
    starting: { phase: "starting", skip: null },
    running: running(),
    sending: sending(),
    ending: transition(running(), { type: "end", code: null, notice: null }),
    done: {
      phase: "done",
      counts: { letters: 0, modelCalls: 0, answered: [] },
    },
  };
  const allowed: Record<string, string[]> = {
    starting: ["started"],
    running: [
      "step_started",
      "step_done",
      "send_saved",
      "end",
      "skip_all",
      "reports_sent",
    ],
    sending: ["send_stage", "send_settled", "reports_sent"],
    ending: ["reports_sent", "reports_delivered"],
    done: [],
  };

  for (const [phase, state] of Object.entries(states)) {
    for (const event of events) {
      const ok = allowed[phase].includes(event.type);
      it(`${phase} ${ok ? "takes" : "refuses"} ${event.type}`, () => {
        if (ok) expect(() => transition(state, event)).not.toThrow();
        else expect(() => transition(state, event)).toThrow(/cannot take/);
      });
    }
  }

  it("survives a round trip through json and the schema in every phase", () => {
    for (const state of Object.values(states)) {
      expect(runStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(
        state,
      );
    }
  });

  it("refuses a state with an unknown phase", () => {
    expect(() => runStateSchema.parse({ phase: "paused" })).toThrow();
  });

  it("throws when step_done finds no step at the cursor", () => {
    const s = running();
    if (s.phase !== "running") throw new Error("not running");
    expect(() =>
      transition(
        { ...s, ctx: { ...s.ctx, cursor: 3 } },
        { type: "step_done", outcome: { report: null } },
      ),
    ).toThrow(/cannot take/);
  });
});

describe("a text nobody took", () => {
  const writeThenTake = (take: "reply" | "save_output") =>
    transition(
      { phase: "starting", skip: null },
      {
        type: "started",
        ctx: {
          steps: [
            { id: "s1", do: "draft" as const, instruction: "write" },
            { id: "s2", do: take, instruction: "take", to: ["sender"] },
          ],
          outgoingHash: null,
          trigger,
        },
      },
    );
  const written = (state: RunState) =>
    transition(state, {
      type: "step_done",
      outcome: {
        report: { status: "done" },
        patch: { draft: { subject: "Re: x", text: "Thanks." } },
      },
    });

  it("stays with the ended run when the step that takes it is skipped", () => {
    const ended = transition(written(writeThenTake("save_output")), {
      type: "step_done",
      outcome: { report: { status: "skipped", code: "nothing_to_do" } },
    });
    expect(ended.phase).toBe("ending");
    if (ended.phase !== "ending") return;
    expect(ended.ctx.pending).toEqual({
      stepId: "s1",
      subject: "Re: x",
      text: "Thanks.",
    });
    expect(ended.ctx.draft).toBeNull();
  });

  it("stays with the ended run when the letter did not leave", () => {
    const saved = transition(written(writeThenTake("reply")), {
      type: "send_saved",
      send: { stepId: "s2", id: "id2", letter },
    });
    const ended = transition(saved, {
      type: "send_settled",
      report: { status: "skipped", code: "undone" },
      ends: false,
      notice: null,
    });
    expect(ended.phase === "ending" && ended.ctx.pending?.text).toBe("Thanks.");
  });

  it("is not kept when the letter left or a step saved it", () => {
    const saved = transition(written(writeThenTake("reply")), {
      type: "send_saved",
      send: { stepId: "s2", id: "id2", letter },
    });
    const left = transition(saved, {
      type: "send_settled",
      report: { status: "done" },
      ends: false,
      notice: null,
    });
    expect(left.phase === "ending" && left.ctx.pending).toBeFalsy();
    const kept = transition(written(writeThenTake("save_output")), {
      type: "step_done",
      outcome: { report: { status: "done", output_ids: ["o1"] } },
    });
    expect(kept.phase === "ending" && kept.ctx.pending).toBeFalsy();
  });

  it("is not kept when a later step placed a text written from it", () => {
    const twoWrites = transition(
      { phase: "starting", skip: null },
      {
        type: "started",
        ctx: {
          steps: [
            { id: "s1", do: "ask" as const, instruction: "summarise" },
            { id: "s2", do: "draft" as const, instruction: "write" },
          ],
          outgoingHash: null,
          trigger,
        },
      },
    );
    const asked = transition(twoWrites, {
      type: "step_done",
      outcome: { report: { status: "done" }, addTexts: { s1: "Summary." } },
    });
    const placed = transition(asked, {
      type: "step_done",
      outcome: {
        report: { status: "done", output_ids: ["o1"] },
        patch: { draft: { subject: "S", text: "Letter.", draftId: "d1" } },
      },
    });
    expect(placed.phase === "ending" && placed.ctx.pending).toBeFalsy();
  });

  it("keeps the letter a Send step wrote itself when it did not leave", () => {
    const base = transition(
      { phase: "starting", skip: null },
      {
        type: "started",
        ctx: {
          steps: [{ id: "s1", do: "reply" as const, instruction: "answer" }],
          outgoingHash: null,
          trigger,
        },
      },
    );
    const saved = transition(base, {
      type: "send_saved",
      send: {
        stepId: "s1",
        id: "id1",
        letter,
        written: { subject: "Re: x", text: "Dear Anna." },
      },
    });
    const ended = transition(saved, {
      type: "send_settled",
      report: { status: "skipped", code: "undone" },
      ends: false,
      notice: null,
    });
    expect(ended.phase === "ending" && ended.ctx.pending).toEqual({
      stepId: "s1",
      subject: "Re: x",
      text: "Dear Anna.",
    });
  });
});

describe("text leaves the state once the result is saved", () => {
  function twoSteps(second: "tag" | "reply") {
    return transition(
      { phase: "starting", skip: null },
      {
        type: "started",
        ctx: {
          steps: [
            { id: "s1", do: "draft" as const, instruction: "write" },
            { id: "s2", do: second, instruction: "next" },
          ],
          outgoingHash: null,
          trigger,
        },
      },
    );
  }
  const saved = {
    type: "step_done" as const,
    outcome: {
      report: { status: "done" as const, output_ids: ["o1"] },
      patch: { draft: { subject: "S", text: "Written." } },
      addTexts: { s1: "Written." },
    },
  };

  it("drops the texts at once when no later step needs them", () => {
    const next = transition(twoSteps("tag"), saved);
    expect(next.phase).toBe("running");
    if (next.phase !== "running") return;
    expect(next.ctx.draft).toBeNull();
    expect(next.ctx.texts).toEqual({});
  });

  it("keeps the texts while a later step writes from them", () => {
    const next = transition(twoSteps("reply"), saved);
    if (next.phase !== "running") throw new Error("not running");
    expect(next.ctx.draft?.text).toBe("Written.");
    expect(next.ctx.texts).toEqual({ s1: "Written." });
  });

  it("takes the text of the result away when the end has saved it", () => {
    const ending = transition(
      transition(
        { phase: "starting", skip: null },
        {
          type: "started",
          ctx: {
            steps: [{ id: "s1", do: "draft" as const, instruction: "write" }],
            outgoingHash: null,
            trigger,
          },
        },
      ),
      {
        type: "step_done",
        outcome: {
          report: null,
          patch: { draft: { subject: "S", text: "Written." } },
        },
      },
    );
    expect(ending.phase === "ending" && ending.ctx.pending).toBeTruthy();
    const settled = transition(ending, {
      type: "result_settled",
      stepId: "s1",
      saved: true,
    });
    if (settled.phase !== "ending") throw new Error("not ending");
    expect(settled.ctx.pending).toBeNull();
    expect(settled.ctx.reports).toEqual([]);
  });
});

describe("a result that could not be saved", () => {
  it("counts as a failed step and leaves no text behind", () => {
    const base = transition(
      { phase: "starting", skip: null },
      {
        type: "started",
        ctx: {
          steps: [{ id: "s1", do: "draft" as const, instruction: "write" }],
          outgoingHash: null,
          trigger,
        },
      },
    );
    const ending = transition(base, {
      type: "step_done",
      outcome: {
        report: null,
        patch: { draft: { subject: "S", text: "Written." } },
      },
    });
    expect(ending.phase === "ending" && ending.ctx.pending).toBeTruthy();
    const settled = transition(ending, {
      type: "result_settled",
      stepId: "s1",
      saved: false,
    });
    if (settled.phase !== "ending") throw new Error("not ending");
    expect(settled.ctx.pending).toBeNull();
    expect(settled.ctx.reports).toEqual([
      {
        id: "s1",
        status: "failed",
        code: "result_not_saved",
        delivered: false,
      },
    ]);
  });
});

describe("the text a Send step wrote itself", () => {
  it("stays as an earlier text for the next Send step, so that one is not left out", () => {
    const base = transition(
      { phase: "starting", skip: null },
      {
        type: "started",
        ctx: {
          steps: [
            { id: "s0", do: "draft" as const, instruction: "write" },
            { id: "s1", do: "send" as const, instruction: "first" },
            { id: "s2", do: "send" as const, instruction: "second" },
          ],
          outgoingHash: null,
          trigger,
        },
      },
    );
    const afterDraft = transition(base, {
      type: "step_done",
      outcome: { report: { status: "skipped", code: "nothing_to_do" } },
    });
    const saved = transition(afterDraft, {
      type: "send_saved",
      send: {
        stepId: "s1",
        id: "id1",
        letter,
        written: { subject: "Hello", text: "Dear Anna." },
      },
    });
    const settled = transition(saved, {
      type: "send_settled",
      report: { status: "done" },
      ends: false,
      notice: null,
    });
    if (settled.phase !== "running") throw new Error("not running");
    expect(settled.ctx.texts).toEqual({ s1: "Dear Anna." });
  });
});
