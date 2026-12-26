import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decide: vi.fn(),
  refuseProject: vi.fn(),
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
  });

  it("fails when no refusal was saved", async () => {
    mocks.refuseProject.mockRejectedValue(new Error("down"));
    await expect(
      refuseSuggestedProject({ userId: "u1", place, projectId: "proj-1" }),
    ).rejects.toThrow("down");
  });
});
