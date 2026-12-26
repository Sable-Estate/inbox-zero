import { describe, expect, it } from "vitest";
import {
  tagFilterStatus,
  canMakeTag,
  matchTags,
  nextState,
  pickerCheck,
  planTagChips,
  tagKindColor,
} from "@/components/tags/tag-model";
import type { TagUse } from "@/utils/engine/types";

const use = (id: string, suggested = false): TagUse => ({
  id,
  name: `Tag ${id}`,
  kind: "topic",
  ...(suggested && { suggested }),
});

describe("tag model", () => {
  it("colours: blue project, purple legal, green customer or supplier, grey topic", () => {
    expect(tagKindColor("project")).toBe("blue");
    expect(tagKindColor("legal")).toBe("purple");
    expect(tagKindColor("company")).toBe("green");
    expect(tagKindColor("topic")).toBe("gray");
  });

  it("shows at most two chips on a row, then the rest as a count", () => {
    const plan = planTagChips([use("1"), use("2"), use("3"), use("4")]);
    expect(plan.shown.map((t) => t.id)).toEqual(["1", "2"]);
    expect(plan.more).toBe(2);
    expect(planTagChips([use("1")]).more).toBe(0);
  });

  it("a check when all selected have the tag, a dash when only some do", () => {
    expect(pickerCheck("a", [[use("a")], [use("a")]])).toBe("on");
    expect(pickerCheck("a", [[use("a")], []])).toBe("some");
    expect(pickerCheck("a", [[use("a")], undefined])).toBe("some");
    expect(pickerCheck("a", [[], []])).toBe("off");
    // a suggestion is not yet a use
    expect(pickerCheck("a", [[use("a", true)]])).toBe("off");
  });

  it("a press puts the tag on unless all have it", () => {
    expect(nextState("on")).toBe("off");
    expect(nextState("some")).toBe("on");
    expect(nextState("off")).toBe("on");
  });

  it("search finds tags by part of the name; a known name offers no new tag", () => {
    const tags = [
      { name: "Alpha", kind: "topic" as const },
      { name: "Beta", kind: "legal" as const },
    ];
    expect(matchTags(tags, " alp ")).toHaveLength(1);
    expect(matchTags(tags, "")).toHaveLength(2);
    expect(canMakeTag(tags, "alpha")).toBe(false);
    expect(canMakeTag(tags, "Gamma")).toBe(true);
    expect(canMakeTag(tags, "  ")).toBe(false);
  });

  describe("the filter by tag in the address", () => {
    const menu = {
      loaded: true,
      enabled: true,
      stale: false,
      failed: false,
      tags: [{ id: "t1" }],
    };
    const ids = { loaded: false, failed: false };

    it("shows no list before the ids are known, and never an unfiltered one", () => {
      expect(tagFilterStatus({ tagParam: "t1", menu, ids }).status).toBe(
        "loading",
      );
      expect(
        tagFilterStatus({
          tagParam: "t1",
          menu: { ...menu, loaded: false },
          ids,
        }).status,
      ).toBe("loading");
      expect(
        tagFilterStatus({
          tagParam: "t1",
          menu,
          ids: { loaded: true, failed: false },
        }).status,
      ).toBe("ready");
    });

    it("a menu that does not answer, a stale menu or failing ids is a failure, not a spinner", () => {
      expect(
        tagFilterStatus({
          tagParam: "t1",
          menu: { ...menu, failed: true, loaded: true },
          ids,
        }).status,
      ).toBe("failed");
      expect(
        tagFilterStatus({
          tagParam: "t1",
          menu: { ...menu, stale: true, tags: [] },
          ids,
        }).status,
      ).toBe("failed");
      expect(
        tagFilterStatus({
          tagParam: "t1",
          menu,
          ids: { loaded: false, failed: true },
        }).status,
      ).toBe("failed");
    });

    it("engine off or a tag that is gone drops the filter; no tag is no filter", () => {
      expect(
        tagFilterStatus({
          tagParam: "t1",
          menu: { ...menu, enabled: false },
          ids,
        }),
      ).toEqual({
        activeTag: null,
        status: "none",
      });
      expect(tagFilterStatus({ tagParam: "gone", menu, ids }).status).toBe(
        "none",
      );
      expect(tagFilterStatus({ tagParam: null, menu, ids }).status).toBe(
        "none",
      );
    });
  });
});
