import { describe, expect, it } from "vitest";
import {
  collaboraFrameSources,
  getCollaboraConfig,
  isEditableFileName,
} from "./config";

describe("collabora config", () => {
  it("is off without COLLABORA_URL", () => {
    expect(getCollaboraConfig({})).toBeNull();
    expect(getCollaboraConfig({ COLLABORA_URL: "  " })).toBeNull();
    expect(collaboraFrameSources(null, true)).toEqual([]);
  });

  it("uses the public address for the server too unless an internal one is set", () => {
    expect(
      getCollaboraConfig({ COLLABORA_URL: "https://editor.example.test/" }),
    ).toEqual({
      publicUrl: "https://editor.example.test",
      internalUrl: "https://editor.example.test",
    });
    expect(
      getCollaboraConfig({
        COLLABORA_URL: "https://editor.example.test",
        COLLABORA_INTERNAL_URL: "http://collabora:9980",
      })?.internalUrl,
    ).toBe("http://collabora:9980");
  });

  it("lets pages embed exactly the editor address, and localhost in development", () => {
    const config = getCollaboraConfig({
      COLLABORA_URL: "https://editor.example.test/x",
    });
    expect(collaboraFrameSources(config, false)).toEqual([
      "https://editor.example.test",
    ]);
    expect(collaboraFrameSources(config, true)).toContain("http://localhost:*");
  });

  it("knows the editable file types", () => {
    for (const name of [
      "a.docx",
      "A.XLSX",
      "a.pptx",
      "a.odt",
      "a.ods",
      "a.odp",
      "a.doc",
      "a.xls",
      "a.ppt",
      "a.rtf",
      "a.csv",
    ])
      expect(isEditableFileName(name)).toBe(true);
    for (const name of ["a.pdf", "a.txt", "docx", "a.docx.exe"])
      expect(isEditableFileName(name)).toBe(false);
  });
});
