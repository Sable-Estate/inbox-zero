import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  toastUndo: vi.fn(),
  toastError: vi.fn(),
  deleteTagAction: vi.fn(),
  restoreDeletedTagAction: vi.fn(),
  confirmPlaceChange: vi.fn(),
  setTagAction: vi.fn(),
  restoreTagStatesAction: vi.fn(),
  refreshAllTags: vi.fn(),
}));
vi.mock("@/components/Toast", () => ({
  toastUndo: mocks.toastUndo,
  toastError: mocks.toastError,
}));
vi.mock("@/components/tags/use-tags", () => ({
  confirmPlaceChange: mocks.confirmPlaceChange,
  refreshAllTags: mocks.refreshAllTags,
  setPlaceTagsLocally: vi.fn(),
}));
vi.mock("@/utils/actions/engine-tags", () => ({
  createTagAction: vi.fn(),
  deleteTagAction: mocks.deleteTagAction,
  deleteTagIfUnusedAction: vi.fn(),
  renameTagAction: vi.fn(),
  restoreDeletedTagAction: mocks.restoreDeletedTagAction,
  restoreTagStatesAction: mocks.restoreTagStatesAction,
  setTagAction: mocks.setTagAction,
}));

import { PARTLY_CHANGED_MESSAGE } from "@/utils/engine/tags/partly-changed";
import {
  deleteTag,
  pressTag,
  type TagContext,
} from "@/components/tags/tag-actions";

const ctx = {
  mutate: vi.fn(),
  text: {
    deleted: "Tag deleted",
    deletedPartly: "Only the first 10,000",
    cantUndo: "Can't undo",
    failed: "Failed",
    partlyChanged: "Some of them may have been changed",
  },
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

  it("a press is confirmed as what the engine has only when nothing waits", async () => {
    const place = { kind: "file" as const, fileId: "f1" };
    const tag = { id: "t1", name: "Acme", kind: "company" as const };
    const press = () =>
      pressTag({ ctx, places: [place], current: new Map(), tag, state: "on" });
    mocks.setTagAction.mockResolvedValue({
      data: { before: [], settled: true },
    });
    await press();
    expect(mocks.confirmPlaceChange).toHaveBeenCalledWith(place, tag, "on");
    mocks.confirmPlaceChange.mockClear();
    mocks.setTagAction.mockResolvedValue({
      data: { before: [], settled: false },
    });
    await press();
    expect(mocks.confirmPlaceChange).not.toHaveBeenCalled();
  });

  it("a failed Undo of a press offers itself again with the places not yet put back", async () => {
    const place = { kind: "file" as const, fileId: "f1" };
    const tag = { id: "t1", name: "Acme", kind: "company" as const };
    const before = [{ place, tagId: "t1", state: "suggested" as const }];
    mocks.setTagAction.mockResolvedValue({
      data: { before, settled: true },
    });
    await pressTag({
      ctx,
      places: [place],
      current: new Map(),
      tag,
      state: "off",
    });
    mocks.restoreTagStatesAction.mockRejectedValue(new Error("offline"));
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.toastUndo).toHaveBeenCalledTimes(2);
    mocks.restoreTagStatesAction.mockResolvedValue({
      data: { settled: true },
    });
    await mocks.toastUndo.mock.calls[1][0].onUndo();
    expect(mocks.restoreTagStatesAction).toHaveBeenLastCalledWith({
      entries: before,
    });
  });

  it("an Undo that is not possible any more says so once and is not offered again", async () => {
    const place = { kind: "file" as const, fileId: "f1" };
    const tag = { id: "t1", name: "Acme", kind: "company" as const };
    const before = [{ place, tagId: "t1", state: "suggested" as const }];
    mocks.setTagAction.mockResolvedValue({ data: { before, settled: true } });
    await pressTag({
      ctx,
      places: [place],
      current: new Map(),
      tag,
      state: "off",
    });
    mocks.restoreTagStatesAction.mockResolvedValue({
      data: { settled: false, outdated: true },
    });
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "Can't undo",
    });
    expect(mocks.toastUndo).toHaveBeenCalledTimes(1);
  });

  it("a press that was partly changed says so", async () => {
    mocks.setTagAction.mockResolvedValue({
      serverError: PARTLY_CHANGED_MESSAGE,
    });
    await pressTag({
      ctx,
      places: [{ kind: "file" as const, fileId: "f1" }],
      current: new Map(),
      tag: { id: "t1", name: "Acme", kind: "company" as const },
      state: "on",
    });
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "Some of them may have been changed",
    });
    // Some of the places did change: their suggestions are read again.
    expect(mocks.refreshAllTags).toHaveBeenLastCalledWith(expect.anything(), [
      { kind: "file", fileId: "f1" },
    ]);
  });
});
