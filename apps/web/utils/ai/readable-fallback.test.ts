import { describe, expect, it, vi } from "vitest";
import { emailToContentForAI } from "./content-sanitizer";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/ai/hidden-html", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/ai/hidden-html")>()),
  removeHiddenHtml: () => {
    throw new Error("cannot read");
  },
}));

describe("the rough reading of html", () => {
  it("keeps text whose attributes only mention hidden", () => {
    const text = emailToContentForAI({
      textHtml: `<p style="overflow: hidden">Clipped</p><p title="a hidden gem">Gem</p><p hidden>Gone</p>`,
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Clipped");
    expect(text).toContain("Gem");
    expect(text).not.toContain("Gone");
  });

  it("drops text with a size or opacity of a real zero", () => {
    const text = emailToContentForAI({
      textHtml: [
        `<p style="font-size:0.9em">Small</p>`,
        `<p style="opacity:0.5">Half</p>`,
        `<p style="font-size:0">ZeroSize</p>`,
        `<p style="font-size:0.0">ZeroPoint</p>`,
        `<p style="font-size:0px">ZeroPixel</p>`,
        `<p style="opacity:0%">ZeroPercent</p>`,
        `<p style="opacity:0">ZeroOpacity</p>`,
        `<p style="font-size:0em">ZeroEm</p>`,
      ].join(""),
      textPlain: "",
      snippet: "",
    });
    expect(text).toContain("Small");
    expect(text).toContain("Half");
    expect(text).not.toMatch(/Zero/);
  });
});
