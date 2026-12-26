import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decide: vi.fn(),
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

vi.mock("@/utils/prisma", () => ({ default: {} }));
vi.mock("@/utils/engine/config", () => ({
  getEngineConfig: () => ({}),
  requireEngineConfig: () => ({}),
}));
vi.mock("@/utils/engine/client", () => ({
  decideTagSuggestion: (...args: unknown[]) => mocks.decide(...args),
  itemSuggestions: (...args: unknown[]) => mocks.itemSuggestions(...args),
  listSubjects: async () => ({ subjects: [] }),
  refuseProjectSuggestion: vi.fn(),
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
vi.mock("@/utils/projects/sources", () => ({ addableSources: () => [] }));

import { decideSuggestedTag } from "@/utils/engine/tags/suggestions";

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
