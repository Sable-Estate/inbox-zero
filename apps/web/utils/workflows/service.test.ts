import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: "http://engine.invalid",
    ENGINE_SERVICE_KEY: "made-up-service-key",
    ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
  },
}));

import {
  confirm,
  copyContent,
  loadLastRuns,
  loadRuns,
  loadVersions,
  loadWorkflow,
  loadWorkflows,
  makeCopy,
  remove,
  restore,
  save,
  share,
  switchOnOff,
} from "@/utils/workflows/service";
import type { WorkflowContent } from "@/utils/workflows/body";

const people: Record<string, { id: string; orgId: string }> = {
  ann: { id: "p-ann", orgId: "org-1" },
  bob: { id: "p-bob", orgId: "org-1" },
  eve: { id: "p-eve", orgId: "org-2" },
  solo: { id: "p-solo", orgId: "private-1" },
};

let engine: FakeEngine;

beforeEach(() => {
  engine = new FakeEngine();
  vi.stubGlobal("fetch", engine.fetch);
  prisma.enginePerson.findFirst.mockImplementation((async ({
    where,
  }: {
    where: { userId: string };
  }) => {
    const person = people[where.userId];
    return person ? { ...person, retiredAt: null } : null;
  }) as never);
  prisma.engineConnection.findMany.mockResolvedValue([
    { id: "conn-ann", source: "gmail", sourceRowId: "acc-ann" },
  ] as never);
  prisma.emailAccount.findMany.mockResolvedValue([
    { id: "acc-ann", email: "ann@example.com" },
  ] as never);
});

const content = (over: Partial<WorkflowContent> = {}): WorkflowContent => ({
  name: "Monday list",
  kind: "workflow",
  trigger: { type: "schedule", days: [1], time: "08:00", time_zone: "UTC" },
  steps: [{ id: "s1", do: "find", instruction: "Open invoices" }],
  ...over,
});

const sending = (to = "me", instruction = "Mail the list") =>
  content({
    steps: [
      { id: "s1", do: "find", instruction: "Open invoices" },
      {
        id: "s2",
        do: "send",
        instruction,
        to: [to],
        source: "gmail",
        connection_id: "conn-ann",
      },
    ],
  });

async function saved(userId: string, c: WorkflowContent, requestId = "r1") {
  const result = await save({ userId, content: c, requestId });
  if (!result.ok) throw new Error(`save failed: ${result.problem}`);
  return result.value;
}

describe("saving and consent", () => {
  it("saves version 1, on, and asks nothing for a workflow that sends nothing", async () => {
    const w = await saved("ann", content());
    expect(w).toMatchObject({ version: 1, state: "ready", outgoing: false });
    expect(JSON.stringify(w)).not.toContain("request_id");
  });

  it("asks once for a workflow that sends, naming who, from where and what", async () => {
    const w = await saved("ann", sending("x@example.com"));
    expect(w).toMatchObject({
      outgoing: true,
      confirmed: false,
      state: "needs_confirmation",
    });
    expect(w.outgoingLines).toEqual([
      {
        stepId: "s2",
        do: "send",
        to: ["x@example.com"],
        mailbox: { state: "linked", email: "ann@example.com" },
        text: "Mail the list",
      },
    ]);
    const ok = await confirm({
      userId: "ann",
      id: w.id,
      hash: w.outgoing_hash!,
    });
    expect(ok).toMatchObject({
      ok: true,
      value: { confirmed: true, state: "ready" },
    });
  });

  it("does not ask again for a new name, time or find words", async () => {
    const w = await saved("ann", sending("x@example.com"));
    await confirm({ userId: "ann", id: w.id, hash: w.outgoing_hash! });
    const next = sending("x@example.com");
    next.name = "Renamed";
    next.trigger = {
      type: "schedule",
      days: [2],
      time: "09:30",
      time_zone: "UTC",
    };
    next.steps[0].instruction = "Other words to find";
    const r = await save({
      userId: "ann",
      id: w.id,
      from: 1,
      content: next,
      requestId: "r2",
    });
    expect(r).toMatchObject({
      ok: true,
      value: { version: 2, confirmed: true },
    });
  });

  it.each([
    ["a new recipient", sending("y@example.com")],
    ["new words of a sending step", sending("x@example.com", "Other words")],
    [
      "another mailbox",
      (() => {
        const c = sending("x@example.com");
        c.steps[1].connection_id = "conn-ann-2";
        return c;
      })(),
    ],
  ])("asks again for %s", async (_name, changed) => {
    const w = await saved("ann", sending("x@example.com"));
    await confirm({ userId: "ann", id: w.id, hash: w.outgoing_hash! });
    const r = await save({
      userId: "ann",
      id: w.id,
      from: 1,
      content: changed,
      requestId: "r2",
    });
    expect(r).toMatchObject({
      ok: true,
      value: { confirmed: false, state: "needs_confirmation" },
    });
  });

  it("says changed when the hash went stale while the question was open", async () => {
    const w = await saved("ann", sending("x@example.com"));
    await save({
      userId: "ann",
      id: w.id,
      from: 1,
      content: sending("y@example.com"),
      requestId: "r2",
    });
    expect(
      await confirm({ userId: "ann", id: w.id, hash: w.outgoing_hash! }),
    ).toEqual({
      ok: false,
      problem: "changed",
    });
  });

  it("keeps the workflow on 'Not now' and allows it later", async () => {
    const w = await saved("ann", sending());
    const read = await loadWorkflow("ann", w.id);
    expect(read).toMatchObject({
      ok: true,
      value: { workflow: { state: "needs_confirmation" } },
    });
    const later = await confirm({
      userId: "ann",
      id: w.id,
      hash: w.outgoing_hash!,
    });
    expect(later).toMatchObject({ ok: true, value: { state: "ready" } });
  });
});

describe("requests that get no answer", () => {
  it("makes one version when a save is sent again with the same request id", async () => {
    engine.loseNextAnswer = false;
    const first = await saved("ann", content(), "same");
    const again = await saved("ann", content(), "same");
    expect(again.id).toBe(first.id);
    expect(engine.workflows.workflows.size).toBe(1);
    const edit = {
      userId: "ann",
      id: first.id,
      from: 1,
      content: content({ name: "B" }),
      requestId: "e1",
    };
    await save(edit);
    const edited = await save(edit);
    expect(edited).toMatchObject({ ok: true, value: { version: 2 } });
    const versions = await loadVersions("ann", first.id);
    expect(versions).toMatchObject({ ok: true });
    if (versions.ok)
      expect(versions.value.map((v) => v.version)).toEqual([2, 1]);
  });

  it("reads again after a switch gets no answer and does not call it failed", async () => {
    const w = await saved("ann", content());
    engine.onRequest = (r) => {
      if (r.path.endsWith("/off")) engine.down = null;
    };
    const original = engine.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const response = await original(url, init);
      if (String(url).endsWith("/off")) throw new TypeError("fetch failed");
      return response;
    });
    const r = await switchOnOff({ userId: "ann", id: w.id, on: false });
    expect(r).toMatchObject({ ok: true, value: { state: "off" } });
  });

  it("says unreachable when the engine is down, with the code only", async () => {
    engine.down = 503;
    expect(await loadWorkflows("ann")).toEqual({
      ok: false,
      problem: "unreachable",
    });
  });
});

describe("two people", () => {
  async function shared() {
    const w = await saved("ann", sending("x@example.com"));
    await share({ userId: "ann", id: w.id, shared: true });
    return w;
  }

  it("lets a stranger with the ids read, change, switch, share, delete or see nothing", async () => {
    const w = await saved("ann", content());
    await saved("ann", content(), "r9");
    expect(await loadWorkflow("eve", w.id)).toEqual({
      ok: false,
      problem: "gone",
    });
    expect(
      await save({
        userId: "eve",
        id: w.id,
        from: 1,
        content: content(),
        requestId: "x",
      }),
    ).toEqual({ ok: false, problem: "gone" });
    expect(await switchOnOff({ userId: "eve", id: w.id, on: true })).toEqual({
      ok: false,
      problem: "gone",
    });
    expect(await share({ userId: "eve", id: w.id, shared: true })).toEqual({
      ok: false,
      problem: "gone",
    });
    expect(await remove("eve", w.id)).toEqual({ ok: false, problem: "gone" });
    expect(await loadRuns("eve", w.id)).toEqual({ ok: false, problem: "gone" });
    expect(await loadVersions("eve", w.id)).toEqual({
      ok: false,
      problem: "gone",
    });
    const list = await loadWorkflows("eve");
    expect(list).toMatchObject({ ok: true, value: { workflows: [] } });
    expect(engine.workflows.workflows.size).toBe(2);
  });

  it("lets a colleague read, switch on, confirm and copy, not change or see versions or runs", async () => {
    const w = await shared();
    engine.workflows.addRun("p-ann", w.id, { by_hand: true });
    const read = await loadWorkflow("bob", w.id);
    expect(read).toMatchObject({
      ok: true,
      value: { workflow: { mine: false, state: "off" } },
    });
    expect(JSON.stringify(read)).not.toContain("conn-ann");

    expect(await loadVersions("bob", w.id)).toEqual({
      ok: false,
      problem: "gone",
    });
    expect(
      await save({
        userId: "bob",
        id: w.id,
        from: 1,
        content: content(),
        requestId: "b1",
      }),
    ).toEqual({ ok: false, problem: "gone" });
    const runs = await loadRuns("bob", w.id);
    expect(runs).toMatchObject({ ok: true, value: { runs: [] } });

    const on = await switchOnOff({ userId: "bob", id: w.id, on: true });
    expect(on).toMatchObject({
      ok: true,
      value: { state: "needs_confirmation" },
    });
    const okd = await confirm({
      userId: "bob",
      id: w.id,
      hash: w.outgoing_hash!,
    });
    expect(okd).toMatchObject({ ok: true, value: { state: "ready" } });
    // The owner's own OK is not touched.
    const mine = await loadWorkflow("ann", w.id);
    expect(mine).toMatchObject({
      ok: true,
      value: { workflow: { mine: true } },
    });
  });

  it("shows a colleague's workflow in the list, and the owner's marker only after the probe", async () => {
    const w = await shared();
    const list = await loadWorkflows("bob");
    expect(list).toMatchObject({
      ok: true,
      value: { workflows: [{ id: w.id }] },
    });
    const probe = await loadLastRuns("bob", [w.id]);
    expect(probe).toMatchObject({
      ok: true,
      value: [{ id: w.id, mine: false }],
    });
    const own = await loadLastRuns("ann", [w.id]);
    expect(own).toMatchObject({ ok: true, value: [{ id: w.id, mine: true }] });
  });

  it("makes a copy with no mailbox or tag of the owner", async () => {
    const w = await shared();
    const copy = await makeCopy({
      userId: "bob",
      id: w.id,
      requestId: "c1",
      name: "Mine",
    });
    expect(copy).toMatchObject({
      ok: true,
      value: { mine: true, confirmed: false },
    });
    const stored = [...engine.workflows.workflows.values()].find(
      (s) => s.owner === "p-bob",
    )!;
    expect(JSON.stringify(stored.versions)).not.toContain("conn-ann");
    expect(
      stored.versions[0].steps.every((s) => !s.connection_id && !s.source),
    ).toBe(true);
  });

  it("says a workflow is gone when it is no longer shared, with no difference from deleted", async () => {
    const w = await shared();
    await share({ userId: "ann", id: w.id, shared: false });
    const unshared = await loadWorkflow("bob", w.id);
    await remove("ann", w.id);
    const deleted = await loadWorkflow("bob", w.id);
    expect(unshared).toEqual(deleted);
    expect(unshared).toEqual({ ok: false, problem: "gone" });
  });

  it("refuses sharing when the person has no organisation", async () => {
    const w = await saved("solo", content());
    expect(await share({ userId: "solo", id: w.id, shared: true })).toEqual({
      ok: false,
      problem: "invalid",
    });
  });

  it("asks a colleague again for every new version", async () => {
    const w = await shared();
    await switchOnOff({ userId: "bob", id: w.id, on: true });
    await confirm({ userId: "bob", id: w.id, hash: w.outgoing_hash! });
    await save({
      userId: "ann",
      id: w.id,
      from: 1,
      content: sending("x@example.com"),
      requestId: "same-hash",
    });
    const read = await loadWorkflow("bob", w.id);
    expect(read).toMatchObject({
      ok: true,
      value: { workflow: { confirmed: false } },
    });
  });
});

describe("restore, delete, mailboxes and runs", () => {
  it("restores an old version as a new newest one", async () => {
    const w = await saved("ann", content());
    await save({
      userId: "ann",
      id: w.id,
      from: 1,
      content: content({ name: "Two" }),
      requestId: "e1",
    });
    const r = await restore({ userId: "ann", id: w.id, version: 1, from: 2 });
    expect(r).toMatchObject({
      ok: true,
      value: { version: 3, name: "Monday list" },
    });
    expect(
      await restore({ userId: "ann", id: w.id, version: 1, from: 2 }),
    ).toEqual({
      ok: false,
      problem: "changed",
    });
  });

  it("deletes for good, also for colleagues", async () => {
    const w = await saved("ann", content());
    await share({ userId: "ann", id: w.id, shared: true });
    expect(await remove("ann", w.id)).toEqual({ ok: true, value: true });
    expect(await loadWorkflow("bob", w.id)).toEqual({
      ok: false,
      problem: "gone",
    });
  });

  it("tries a failed final delete once more, and the second try works", async () => {
    const w = await saved("ann", content());
    failDeletes(1);
    expect(await remove("ann", w.id)).toEqual({ ok: true, value: true });
    expect(deletes()).toBe(2);
    expect(await loadWorkflow("ann", w.id)).toMatchObject({ ok: false });
  });

  it("says it failed when the final delete fails twice, and keeps the workflow", async () => {
    const w = await saved("ann", content());
    failDeletes(2);
    expect(await remove("ann", w.id)).toEqual({
      ok: false,
      problem: "unreachable",
    });
    expect(deletes()).toBe(2);
    expect(await loadWorkflow("ann", w.id)).toMatchObject({ ok: true });
  });

  it("takes a 404 on the final delete as gone, with no second try", async () => {
    const w = await saved("ann", content());
    expect(await remove("ann", w.id)).toEqual({ ok: true, value: true });
    expect(await remove("ann", w.id)).toEqual({ ok: false, problem: "gone" });
    expect(deletes()).toBe(2);
  });

  it("does not delete a newer version on the second try", async () => {
    let saved2 = false;
    const w = await saved("ann", content());
    let first = true;
    engine.forced.push({
      status: 503,
      code: "storage_unavailable",
      match: (r) => {
        if (r.method !== "DELETE" || !first) return false;
        first = false;
        return true;
      },
    });
    // Another window saves version 2 before the second try; the save is
    // awaited so the second read always sees it.
    engine.onRequest = async (r) => {
      if (r.method === "DELETE" && !saved2) {
        saved2 = true;
        await save({
          userId: "ann",
          id: w.id,
          from: 1,
          content: content({ name: "Two" }),
          requestId: "e3",
        });
      }
    };
    expect(await remove("ann", w.id, 1)).toMatchObject({ ok: false });
    expect(await loadWorkflow("ann", w.id)).toMatchObject({
      ok: true,
      value: { workflow: { version: 2 } },
    });
  });

  it("takes a delete whose answers were lost as done when the workflow is gone", async () => {
    const w = await saved("ann", content());
    let seen = 0;
    engine.onRequest = async (r) => {
      if (r.method === "DELETE" && ++seen === 1)
        engine.workflows.workflows.delete(w.id);
    };
    failDeletes(2);
    expect(await remove("ann", w.id)).toEqual({ ok: true, value: true });
  });

  it("deletes after a first save only while it still has the version that was saved", async () => {
    const w = await saved("ann", content());
    await save({
      userId: "ann",
      id: w.id,
      from: 1,
      content: content({ name: "Two" }),
      requestId: "e2",
    });
    expect(await remove("ann", w.id, w.version)).toEqual({
      ok: false,
      problem: "changed",
    });
    expect(await loadWorkflow("ann", w.id)).toMatchObject({ ok: true });
    expect(await remove("ann", w.id, 2)).toEqual({ ok: true, value: true });
    expect(await loadWorkflow("ann", w.id)).toMatchObject({ ok: false });
  });

  it("says still setting up when the engine does not know the person yet", async () => {
    const w = await saved("ann", content());
    engine.workflows.unknownPeople.add("p-ann");
    expect(await loadWorkflow("ann", w.id)).toEqual({
      ok: false,
      problem: "setting_up",
    });
    expect(await switchOnOff({ userId: "ann", id: w.id, on: false })).toEqual({
      ok: false,
      problem: "setting_up",
    });
  });

  it("says the mailbox is missing when it is not linked any more", async () => {
    const w = await saved("ann", sending());
    engine.workflows.unlinked.add("conn-ann");
    expect(await switchOnOff({ userId: "ann", id: w.id, on: true })).toEqual({
      ok: false,
      problem: "mailbox_missing",
    });
    expect(
      await confirm({ userId: "ann", id: w.id, hash: w.outgoing_hash! }),
    ).toEqual({
      ok: false,
      problem: "mailbox_missing",
    });
    const read = await loadWorkflow("ann", w.id);
    expect(read).toMatchObject({
      ok: true,
      value: {
        workflow: { missing_mailboxes: [{ connection_id: "conn-ann" }] },
      },
    });
  });

  it("says setting up when nothing of the person has been read yet", async () => {
    prisma.enginePerson.findFirst.mockResolvedValue(null);
    expect(
      await save({ userId: "nobody", content: content(), requestId: "r" }),
    ).toEqual({
      ok: false,
      problem: "setting_up",
    });
    expect(await loadWorkflows("nobody")).toMatchObject({
      ok: true,
      value: { workflows: [], settingUp: true },
    });
  });

  it("lists nothing for a person the engine does not know yet", async () => {
    engine.workflows.unknownPeople.add("p-ann");
    expect(await loadWorkflows("ann")).toMatchObject({
      ok: true,
      value: { workflows: [], settingUp: true },
    });
  });

  it("reads runs five at a time and summarises the last one", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++)
      ids.push((await saved("ann", content({ name: `W${i}` }), `r${i}`)).id);
    engine.workflows.addRun("p-ann", ids[0], { finished: false });
    engine.workflows.addRun("p-ann", ids[1], {
      reports: [{ id: "s1", status: "failed", code: "no_such_tag" }],
      step_states: [{ id: "s1", status: "failed" }],
    });
    engine.workflows.addRun("p-ann", ids[2], {
      reports: [{ id: "s1", status: "done" }],
      step_states: [{ id: "s1", status: "done" }],
    });
    engine.workflows.addRun("p-ann", ids[3], {
      reports: [{ id: "s1", status: "skipped", code: "nothing_to_do" }],
      step_states: [{ id: "s1", status: "skipped" }],
    });
    engine.requests = [];
    let inFlight = 0;
    let peak = 0;
    engine.onRequest = async (r) => {
      if (!r.path.endsWith("/runs/list")) return;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
    };
    const r = await loadLastRuns("ann", ids);
    expect(peak).toBeLessThanOrEqual(5);
    if (!r.ok) throw new Error("failed");
    const by = (id: string) => r.value.find((v) => v.id === id)!.last;
    expect(by(ids[0])).toEqual({ state: "running" });
    expect(by(ids[1])).toMatchObject({ state: "problem", code: "no_such_tag" });
    expect(by(ids[2])).toMatchObject({ state: "done" });
    expect(by(ids[3])).toMatchObject({ state: "nothing" });
    expect(by(ids[4])).toEqual({ state: "none" });
  });

  it("pages runs five at a time with before", async () => {
    const w = await saved("ann", content());
    for (let i = 0; i < 60; i++) engine.workflows.addRun("p-ann", w.id, {});
    const first = await loadRuns("ann", w.id);
    if (!first.ok) throw new Error("failed");
    expect(first.value.runs).toHaveLength(50);
    const next = await loadRuns("ann", w.id, first.value.before!);
    expect(next).toMatchObject({ ok: true, value: { before: null } });
  });

  it("copies a trigger without tags or the owner's subject", () => {
    const c = copyContent(
      {
        trigger: {
          type: "new_item",
          match: { words: ["a"], tags: ["t"], subject_id: "s" },
        },
        steps: [{ id: "s1", do: "tag", instruction: "x", subject_id: "s" }],
        kind: "workflow",
      } as never,
      "N",
    );
    expect(c.trigger).toEqual({ type: "new_item", match: { words: ["a"] } });
    expect(c.steps[0]).toEqual({ id: "s1", do: "tag", instruction: "x" });
  });
});

describe("what a colleague never gets, and the copy that must not match more", () => {
  it("gives a colleague no id of the owner's mailbox, also when it is unlinked", async () => {
    const w = await saved("ann", sending("x@example.com"));
    await share({ userId: "ann", id: w.id, shared: true });
    engine.workflows.unlinked.add("conn-ann");
    const read = await loadWorkflow("bob", w.id);
    expect(JSON.stringify(read)).not.toContain("conn-ann");
    expect(read).toMatchObject({
      ok: true,
      value: {
        workflow: {
          missing_mailboxes: [{ connection_id: "", source: "gmail" }],
        },
      },
    });
    const list = await loadWorkflows("bob");
    expect(JSON.stringify(list)).not.toContain("conn-ann");
  });

  it("keeps a copy off when it loses the owner's tags, so it matches nothing until looked at", async () => {
    const w = await saved(
      "ann",
      content({
        trigger: {
          type: "new_item",
          match: { tags: ["t1"], words: ["invoice"] },
        },
        steps: [{ id: "s1", do: "archive", instruction: "Archive it" }],
      }),
    );
    await share({ userId: "ann", id: w.id, shared: true });
    const copy = await makeCopy({
      userId: "bob",
      id: w.id,
      requestId: "c1",
      name: "Mine",
    });
    expect(copy).toMatchObject({
      ok: true,
      value: { state: "off", trigger: { match: { words: ["invoice"] } } },
    });
    const plain = await saved("ann", content(), "plain");
    await share({ userId: "ann", id: plain.id, shared: true });
    expect(
      await makeCopy({
        userId: "bob",
        id: plain.id,
        requestId: "c2",
        name: "Mine",
      }),
    ).toMatchObject({
      ok: true,
      value: { state: "ready" },
    });
  });

  it("says unreachable, and shows nothing to edit, when whose it is can't be told", async () => {
    const w = await saved("ann", content());
    const original = engine.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
      String(url).endsWith("/versions")
        ? new Response("{}", { status: 503 })
        : original(url, init),
    );
    expect(await loadWorkflow("ann", w.id)).toEqual({
      ok: false,
      problem: "unreachable",
    });
  });

  it("does not take a restore without an answer for done when someone else saved meanwhile", async () => {
    const w = await saved("ann", content());
    await save({
      userId: "ann",
      id: w.id,
      from: 1,
      content: content({ name: "Two" }),
      requestId: "e1",
    });
    const original = engine.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const response = await original(url, init);
      if (String(url).endsWith("/restore")) {
        // The restore lands, then another window saves, then the answer is lost.
        await original(`http://engine.invalid/v1/workflows/${w.id}`, {
          ...init,
          body: JSON.stringify({
            ...content({ name: "Other window" }),
            app: "raven-elite",
            request_id: "e2",
            from: 3,
          }),
        });
        throw new TypeError("fetch failed");
      }
      return response;
    });
    const r = await restore({ userId: "ann", id: w.id, version: 1, from: 2 });
    expect(r).toEqual({ ok: false, problem: "unreachable" });
  });
});

function failDeletes(times: number) {
  let left = times;
  engine.forced.push({
    status: 503,
    code: "storage_unavailable",
    match: (r) => {
      if (r.method !== "DELETE" || left === 0) return false;
      left -= 1;
      return true;
    },
  });
}

function deletes() {
  return engine.requests.filter(
    (r) => r.method === "DELETE" && r.path.startsWith("/v1/workflows/"),
  ).length;
}
