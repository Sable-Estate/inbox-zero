import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  toastUndo: vi.fn(),
  deleteTagAction: vi.fn(),
  restoreDeletedTagAction: vi.fn(),
}));
vi.mock("@/components/Toast", () => ({
  toastUndo: mocks.toastUndo,
  toastError: vi.fn(),
}));
vi.mock("@/components/tags/use-tags", () => ({
  refreshAllTags: vi.fn(),
  setPlaceTagsLocally: vi.fn(),
}));
vi.mock("@/utils/actions/engine-tags", () => ({
  createTagAction: vi.fn(),
  deleteTagAction: mocks.deleteTagAction,
  deleteTagIfUnusedAction: vi.fn(),
  renameTagAction: vi.fn(),
  restoreDeletedTagAction: mocks.restoreDeletedTagAction,
  restoreTagStatesAction: vi.fn(),
  setTagAction: vi.fn(),
}));

import { deleteTag, type TagContext } from "@/components/tags/tag-actions";

const ctx = {
  mutate: vi.fn(),
  text: { deleted: "Tag deleted", deletedPartly: "Only the first 10,000" },
} as unknown as TagContext;

describe("deleteTag", () => {
  beforeEach(() => vi.clearAllMocks());

  it("says at the Undo that only the first 10,000 uses come back", async () => {
    mocks.deleteTagAction.mockResolvedValue({
      data: { tag: { name: "x", kind: "topic" }, uses: [], truncated: true },
    });
    await deleteTag(ctx, "t1");
    expect(mocks.toastUndo.mock.calls[0][0].message).toBe(
      "Only the first 10,000",
    );
  });

  it("says nothing extra when everything comes back", async () => {
    mocks.deleteTagAction.mockResolvedValue({
      data: { tag: { name: "x", kind: "topic" }, uses: [], truncated: false },
    });
    await deleteTag(ctx, "t1");
    expect(mocks.toastUndo.mock.calls[0][0].message).toBe("Tag deleted");
  });

  it("a failed Undo offers itself again with the same uses", async () => {
    mocks.deleteTagAction.mockResolvedValue({
      data: {
        tag: { name: "x", kind: "topic" },
        uses: [{ connectionId: "c", refKind: "thread", ref: "t" }],
        truncated: false,
      },
    });
    mocks.restoreDeletedTagAction.mockResolvedValue({ serverError: "down" });
    await deleteTag(ctx, "t1");
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.toastUndo).toHaveBeenCalledTimes(2);
    await mocks.toastUndo.mock.calls[1][0].onUndo();
    expect(mocks.restoreDeletedTagAction).toHaveBeenLastCalledWith({
      name: "x",
      kind: "topic",
      uses: [{ connectionId: "c", refKind: "thread", ref: "t" }],
    });
  });
});
