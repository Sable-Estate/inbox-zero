import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decide: vi.fn(),
  refuseProject: vi.fn(),
  undoDecision: vi.fn(),
  itemSuggestions: vi.fn(),
  searchEngine: vi.fn(),
}));
const subject = { personId: "p1", orgId: "o1" };
const place = {
  kind: "email" as const,
  emailAccountId: "acc1",
  threadId: "thread-1",
};
const target = {
  connectionId: "conn",
  source: "gmail",
  refKind: "thread",
  ref: "t1",
};

vi.mock("@/utils/prisma", () => ({
  default: {
    projectHidden: { findMany: async () => [] },
    projectItem: { findFirst: async () => null },
  },
}));
vi.mock("@/utils/engine/config", () => ({
  getEngineConfig: () => ({}),
  requireEngineConfig: () => ({}),
}));
vi.mock("@/utils/engine/client", () => ({
  decideTagSuggestion: (...args: unknown[]) => mocks.decide(...args),
  itemSuggestions: (...args: unknown[]) => mocks.itemSuggestions(...args),
  listSubjects: async () => ({
    subjects: [{ id: "proj-1", name: "Harbor", archived: false }],
  }),
  refuseProjectSuggestion: (...args: unknown[]) => mocks.refuseProject(...args),
  undoDecision: (...args: unknown[]) => mocks.undoDecision(...args),
}));
vi.mock("@/utils/engine/search", () => ({
  keepLiveItems: async () => ({ keptItems: [] }),
  searchEngine: (...args: unknown[]) => mocks.searchEngine(...args),
}));
vi.mock("@/utils/engine/tags/places", () => ({
  resolvePlaces: async () => ({
    subject,
    targets: new Map([["email:acc1:thread-1", [target]]]),
  }),
}));
vi.mock("@/utils/engine/tags/read", () => ({
  readPlaceTags: async () => ({
    enabled: true,
    stale: false,
    tags: {},
    waiting: {},
  }),
}));
vi.mock("@/utils/projects/sources", () => ({
  addableSources: () => ["gmail"],
}));

import {
  decideSuggestedTag,
  refuseSuggestedProject,
  undoSuggestionDecisions,
} from "@/utils/engine/tags/suggestions";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decide.mockResolvedValue({ decision: { id: "d1" } });
  mocks.searchEngine.mockResolvedValue({
    items: ["m1", "m2"].map((id) => ({
      connection_id: "conn",
      item_id: id,
      source: "gmail",
    })),
  });
  mocks.itemSuggestions.mockResolvedValue({
    suggestions: ["m1", "m2"].map((id) => ({
      kind: "tag",
      tag_id: "tag-1",
      name: "Taxes",
      tag_kind: "topic",
      strength: 1,
      item: { connection_id: "conn", item_id: id },
    })),
  });
});

describe("answering a suggested tag for a place", () => {
  it("No refuses for the same items and threads that Yes accepts", async () => {
    await decideSuggestedTag({
      userId: "u1",
      place,
      tagId: "tag-1",
      action: "accept",
    });
    await decideSuggestedTag({
      userId: "u1",
      place,
      tagId: "tag-1",
      action: "refuse",
    });
    const [accept, refuse] = mocks.decide.mock.calls;
    expect(accept[2]).toBe("accept");
    expect(refuse[2]).toBe("refuse");
    expect(accept[3]).toEqual({
      threads: [{ connection_id: "conn", thread: "t1" }],
    });
    expect(refuse[3]).toEqual(accept[3]);
  });

  it("gives the decision's id, which is what Undo takes back", async () => {
    const answer = await decideSuggestedTag({
      userId: "u1",
      place,
      tagId: "tag-1",
      action: "refuse",
    });
    expect(answer).toEqual({ decisionId: "d1" });
  });

  it("says not found for a suggestion that is not shown", async () => {
    await expect(
      decideSuggestedTag({
        userId: "u1",
        place,
        tagId: "other-tag",
        action: "refuse",
      }),
    ).rejects.toThrow("This was not found.");
    expect(mocks.decide).not.toHaveBeenCalled();
  });
});

describe("refusing a suggested project for a place", () => {
  beforeEach(() => {
    let n = 0;
    mocks.refuseProject.mockImplementation(async () => ({
      decision: { id: `r${++n}` },
    }));
    mocks.itemSuggestions.mockResolvedValue({
      suggestions: [
        {
          kind: "project",
          project_id: "proj-1",
          members_count: 2,
          strength: 1,
          item: { connection_id: "conn", item_id: "m1" },
        },
      ],
    });
  });

  it("refuses for every item of the place, one call each, and gives all the ids for Undo", async () => {
    const answer = await refuseSuggestedProject({
      userId: "u1",
      place,
      projectId: "proj-1",
    });
    const items = mocks.refuseProject.mock.calls.map((c) => c[1].item.item_id);
    expect(items.sort()).toEqual(["m1", "m2"]);
    for (const call of mocks.refuseProject.mock.calls)
      expect(call[1]).toMatchObject({
        kind: "project",
        action: "refuse",
        project_id: "proj-1",
      });
    expect(answer.decisionIds.sort()).toEqual(["r1", "r2"]);
    expect(answer.complete).toBe(true);
  });

  it("keeps the ids of the refusals that were saved when another item's call fails", async () => {
    mocks.refuseProject
      .mockResolvedValueOnce({ decision: { id: "r1" } })
      .mockRejectedValueOnce(new Error("down"));
    const answer = await refuseSuggestedProject({
      userId: "u1",
      place,
      projectId: "proj-1",
    });
    expect(answer.decisionIds).toEqual(["r1"]);
    expect(answer.complete).toBe(false);
  });

  it("fails when no refusal was saved", async () => {
    mocks.refuseProject.mockRejectedValue(new Error("down"));
    await expect(
      refuseSuggestedProject({ userId: "u1", place, projectId: "proj-1" }),
    ).rejects.toThrow("down");
  });

  it("refuses all 45 emails of a conversation, and Undo takes back exactly these", async () => {
    const emails = Array.from({ length: 45 }, (_, i) => `m${i}`);
    mocks.searchEngine.mockResolvedValue({
      items: emails.map((id) => ({
        connection_id: "conn",
        item_id: id,
        source: "gmail",
      })),
      next_cursor: null,
    });
    const answer = await refuseSuggestedProject({
      userId: "u1",
      place,
      projectId: "proj-1",
    });
    expect(mocks.refuseProject).toHaveBeenCalledTimes(45);
    expect(answer.decisionIds).toHaveLength(45);
    expect(answer.complete).toBe(true);

    mocks.undoDecision.mockResolvedValue({ undone: true });
    const undone = await undoSuggestionDecisions(subject, answer.decisionIds);
    expect(mocks.undoDecision.mock.calls.map((c) => c[1]).sort()).toEqual(
      [...answer.decisionIds].sort(),
    );
    expect(undone).toEqual({ complete: true, left: [] });
  });

  it("reads a long conversation page by page, at most 500 emails, and says it is not complete", async () => {
    mocks.searchEngine.mockImplementation(
      async (_u: string, request: { cursor?: string }) => {
        const page = Number(request.cursor ?? 0);
        return {
          items: Array.from({ length: 100 }, (_, i) => ({
            connection_id: "conn",
            item_id: page === 0 && i === 0 ? "m1" : `p${page}-${i}`,
            source: "gmail",
          })),
          next_cursor: String(page + 1),
        };
      },
    );
    const answer = await refuseSuggestedProject({
      userId: "u1",
      place,
      projectId: "proj-1",
    });
    expect(mocks.searchEngine.mock.calls.length).toBeLessThanOrEqual(6);
    expect(answer.decisionIds).toHaveLength(500);
    expect(answer.complete).toBe(false);
  });

  it("says it is not complete when the last page was cut at 500 emails", async () => {
    mocks.searchEngine.mockImplementation(
      async (_u: string, request: { cursor?: string }) => {
        const page = Number(request.cursor ?? 0);
        return {
          items: Array.from({ length: page === 5 ? 100 : 90 }, (_, i) => ({
            connection_id: "conn",
            item_id: page === 0 && i === 0 ? "m1" : `q${page}-${i}`,
            source: "gmail",
          })),
          next_cursor: page === 5 ? null : String(page + 1),
        };
      },
    );
    mocks.refuseProject.mockClear();
    const answer = await refuseSuggestedProject({
      userId: "u1",
      place,
      projectId: "proj-1",
    });
    expect(answer.decisionIds).toHaveLength(500);
    expect(answer.complete).toBe(false);
  });

  it("an Undo where some calls fail keeps going and says it is not complete", async () => {
    mocks.undoDecision
      .mockResolvedValueOnce({ undone: true })
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce({ undone: true });
    await expect(
      undoSuggestionDecisions(subject, ["a", "b", "c"]),
    ).resolves.toEqual({ complete: false, left: ["b"] });
  });

  it("an Undo of many stops at the same time limit as refusing and returns the ids that are left", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `d${i}`);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    mocks.undoDecision.mockImplementation(async () => {
      now += 31_000;
      return { undone: true };
    });
    try {
      const undone = await undoSuggestionDecisions(subject, ids);
      const taken = mocks.undoDecision.mock.calls.map((c) => c[1]);
      expect(taken.length).toBeLessThan(ids.length);
      expect(undone.complete).toBe(false);
      expect([...taken, ...undone.left].sort()).toEqual([...ids].sort());
    } finally {
      clock.mockRestore();
    }
  });
});
