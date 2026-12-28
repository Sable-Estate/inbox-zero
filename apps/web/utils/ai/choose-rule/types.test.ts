import { describe, expect, it } from "vitest";
import { serializeMatchReasons } from "@/utils/ai/choose-rule/types";
import { serializedMatchMetadataSchema } from "@/utils/ai/assistant/chat-context-validation";
import { formatSerializedMatchMetadata } from "@/utils/ai/assistant/chat";

describe("CONVERSATION match reason", () => {
  it("survives serializing and parsing, and old rows still parse", () => {
    const serialized = serializeMatchReasons([{ type: "CONVERSATION" }]);

    expect(serialized).toEqual([{ type: "CONVERSATION" }]);
    expect(serializedMatchMetadataSchema.parse(serialized)).toEqual(serialized);
    expect(
      serializedMatchMetadataSchema.parse([{ type: "STATIC" }, { type: "AI" }]),
    ).toEqual([{ type: "STATIC" }, { type: "AI" }]);
  });

  it("reads 'Same conversation as before' for the assistant", () => {
    expect(formatSerializedMatchMetadata([{ type: "CONVERSATION" }])).toEqual([
      "Same conversation as before",
    ]);
  });
});
