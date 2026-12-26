import { describe, expect, it } from "vitest";
import type { ToolSet } from "ai";
import { readableRequest, readableTools } from "./readable-request";

const hidden = String.fromCodePoint(0xe_00_41, 0xe_00_42);

describe("readableRequest", () => {
  it("cleans prompts and messages", () => {
    const result = readableRequest({
      prompt: `Hi${hidden} there`,
      messages: [
        { role: "user", content: `Hello\u200B${hidden}` },
        { role: "user", content: [{ type: "text", text: `A${hidden}` }] },
      ],
      temperature: 0.2,
    });

    expect(result).toEqual({
      prompt: "Hi there",
      messages: [
        { role: "user", content: "Hello" },
        { role: "user", content: [{ type: "text", text: "A" }] },
      ],
      temperature: 0.2,
    });
  });

  it("leaves options without a prompt or messages alone", () => {
    expect(readableRequest({ temperature: 1 })).toEqual({ temperature: 1 });
  });
});

describe("readableTools", () => {
  it("cleans what a tool returns to the model", async () => {
    const tools = {
      lookup: {
        description: "x",
        inputSchema: {},
        execute: async () => ({ text: `Note${hidden}`, count: 2 }),
      },
    } as unknown as ToolSet;

    const wrapped = readableTools(tools);
    const output = await wrapped.lookup.execute?.({}, {
      toolCallId: "1",
      messages: [],
    } as never);

    expect(output).toEqual({ text: "Note", count: 2 });
  });

  it("reads a description or html from a tool as the text a reader sees", async () => {
    const tools = {
      lookup: {
        description: "x",
        inputSchema: {},
        execute: async () => ({
          description:
            '<div style="display:none">SECRETWORDS</div>Lunch at noon',
          html: "<p hidden>SECRETWORDS</p><p>Shown</p>",
        }),
      },
    } as unknown as ToolSet;

    const output = await readableTools(tools).lookup.execute?.({}, {
      toolCallId: "1",
      messages: [],
    } as never);

    expect(output).toEqual({ description: "Lunch at noon", html: "Shown" });
  });

  it("returns undefined tools unchanged", () => {
    expect(readableTools(undefined)).toBeUndefined();
  });
});
