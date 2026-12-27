import { describe, expect, it } from "vitest";
import { statusFromEditorMessage } from "./editor-status";

const editorOrigin = "https://editor.example.test";
const modified = (Modified: boolean) =>
  JSON.stringify({ MessageId: "Doc_ModifiedStatus", Values: { Modified } });

describe("statusFromEditorMessage", () => {
  it("follows the editor's modified status", () => {
    expect(
      statusFromEditorMessage({
        data: modified(true),
        origin: editorOrigin,
        editorOrigin,
      }),
    ).toBe("saving");
    expect(
      statusFromEditorMessage({
        data: { MessageId: "Doc_ModifiedStatus", Values: { Modified: false } },
        origin: editorOrigin,
        editorOrigin,
      }),
    ).toBe("saved");
  });

  it("ignores messages from any other address and other messages", () => {
    expect(
      statusFromEditorMessage({
        data: modified(true),
        origin: "https://evil.example.test",
        editorOrigin,
      }),
    ).toBeNull();
    expect(
      statusFromEditorMessage({
        data: "not json",
        origin: editorOrigin,
        editorOrigin,
      }),
    ).toBeNull();
    expect(
      statusFromEditorMessage({
        data: { MessageId: "App_LoadingStatus" },
        origin: editorOrigin,
        editorOrigin,
      }),
    ).toBeNull();
  });
});
