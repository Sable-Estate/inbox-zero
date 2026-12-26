import { describe, expect, it } from "vitest";
import type { DraftWorkflow } from "@/utils/workflows/draft/types";
import { problemsOf, settleMailboxes, toContent } from "./editor-state";

const base = (over: Partial<DraftWorkflow> = {}): DraftWorkflow => ({
  name: "Plan",
  kind: "workflow",
  trigger: { type: "hand" },
  steps: [{ id: "s1", do: "find", instruction: "Open invoices" }],
  ...over,
});

describe("editor problems", () => {
  it("is fine for a plain workflow", () => {
    expect(problemsOf(base())).toEqual([]);
  });

  it("asks for a name, words, days and who gets it", () => {
    const draft = base({
      name: " ",
      trigger: { type: "schedule", days: [], time: "08:00", time_zone: "UTC" },
      steps: [
        { id: "s1", do: "ask", instruction: "" },
        { id: "s2", do: "send", instruction: "Mail it", to: [] },
      ],
    });
    expect(problemsOf(draft)).toEqual(
      expect.arrayContaining([
        { field: "name" },
        { field: "days" },
        { field: "text", stepId: "s1" },
        { field: "to", stepId: "s2" },
      ]),
    );
  });

  it("allows sender and thread only after a new item", () => {
    const step = {
      id: "s1",
      do: "reply" as const,
      instruction: "Answer",
      to: ["sender"],
    };
    expect(problemsOf(base({ steps: [step] }))).toContainEqual({
      field: "from_new_item",
      stepId: "s1",
    });
    expect(
      problemsOf(
        base({ steps: [step], trigger: { type: "new_item", match: {} } }),
      ),
    ).toEqual([]);
  });

  it("keeps post and invite as they were, and asks nothing of their words", () => {
    const draft = base({
      steps: [{ id: "s1", do: "post", instruction: "", to: ["channel"] }],
    });
    expect(problemsOf(draft)).toEqual([]);
    expect(toContent(draft).steps[0]).toEqual({
      id: "s1",
      do: "post",
      instruction: "",
      to: ["channel"],
    });
  });

  it("leaves empty match lists out and sorts the days", () => {
    const content = toContent(
      base({
        trigger: {
          type: "new_item",
          match: { words: [], people: ["a@example.com"] },
        },
      }),
    );
    expect(content.trigger).toEqual({
      type: "new_item",
      match: { people: ["a@example.com"] },
    });
    const days = toContent(
      base({
        trigger: {
          type: "schedule",
          days: [3, 0, 3],
          time: "08:00",
          time_zone: "UTC",
        },
      }),
    );
    expect(days.trigger).toMatchObject({ days: [0, 3] });
  });
});

describe("mailboxes of the steps when saving", () => {
  const box = (id: string) => ({ connectionId: id, source: "gmail" });
  const steps = [
    {
      id: "a",
      do: "find",
      instruction: "x",
      source: "gmail",
      connection_id: "old",
    },
    {
      id: "b",
      do: "send",
      instruction: "y",
      to: ["me"],
      source: "gmail",
      connection_id: "old",
    },
  ] as DraftWorkflow["steps"];

  it("asks only for a step that sends or forwards, and drops the old mailbox of the others", () => {
    const result = settleMailboxes(steps, [box("one"), box("two")]);
    expect(result.ask).toEqual(["b"]);
    expect(result.steps[0]).not.toHaveProperty("connection_id");
    expect(result.steps[0]).not.toHaveProperty("source");
  });

  it("replaces the old mailbox of a sending step without a question when only one is linked", () => {
    const result = settleMailboxes(steps, [box("one")]);
    expect(result.ask).toEqual([]);
    expect(result.steps[1]).toMatchObject({ connection_id: "one" });
    expect(result.steps[0]).not.toHaveProperty("connection_id");
  });

  it("keeps the source and connection of a find step that is not a mailbox", () => {
    const found = [
      {
        id: "a",
        do: "find",
        instruction: "x",
        source: "drive",
        connection_id: "d1",
      },
      { id: "b", do: "find", instruction: "y", source: "chat" },
    ] as DraftWorkflow["steps"];
    const result = settleMailboxes(found, [box("one"), box("two")]);
    expect(result.ask).toEqual([]);
    expect(result.steps).toEqual(found);
  });

  it("gives a drive step that became a send step the only mailbox, or asks", () => {
    const turned = [
      {
        id: "a",
        do: "send",
        instruction: "x",
        to: ["me"],
        source: "drive",
        connection_id: "d1",
      },
    ] as DraftWorkflow["steps"];
    const one = settleMailboxes(turned, [box("one")]);
    expect(one.steps[0]).toMatchObject({
      source: "gmail",
      connection_id: "one",
    });
    expect(settleMailboxes(turned, [box("one"), box("two")]).ask).toEqual([
      "a",
    ]);
  });

  it("gives a sending step that arrives without a mailbox the only one, or asks when there are several", () => {
    const bare = [
      { id: "a", do: "send", instruction: "x", to: ["me"] },
      { id: "b", do: "find", instruction: "y" },
    ] as DraftWorkflow["steps"];
    const one = settleMailboxes(bare, [box("one")]);
    expect(one.ask).toEqual([]);
    expect(one.steps[0]).toMatchObject({
      source: "gmail",
      connection_id: "one",
    });
    expect(one.steps[1]).not.toHaveProperty("connection_id");
    const two = settleMailboxes(bare, [box("one"), box("two")]);
    expect(two.ask).toEqual(["a"]);
  });

  it("asks nothing when only a find step has an old mailbox", () => {
    const result = settleMailboxes([steps[0]], [box("one"), box("two")]);
    expect(result.ask).toEqual([]);
    expect(result.steps[0]).not.toHaveProperty("connection_id");
  });
});
