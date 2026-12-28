import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";

vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: "https://engine.example.test",
    ENGINE_SERVICE_KEY: "made-up-service-key",
    ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
  },
}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/projects/read", () => ({
  listProjectsFor: vi.fn(async () => []),
}));

import prisma from "@/utils/__mocks__/prisma";
import { listProjectsFor } from "@/utils/projects/read";
import { answerQuestion, askQuestion } from "@/utils/engine/client";
import {
  answerQuestionForMcp,
  askQuestionForMcp,
  deleteDecisionForMcp,
  searchDecisionsForMcp,
} from "@/utils/mcp/decision-tools";
import { WorkflowToolError } from "@/utils/mcp/saved-workflow-tools";
import type { Logger } from "@/utils/logger";

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  trace: vi.fn(),
  with: vi.fn(),
} as unknown as Logger;
const people: Record<string, { id: string; orgId: string }> = {
  anna: { id: "p-anna", orgId: "o1" },
  ben: { id: "p-ben", orgId: "o1" },
};
let engine: FakeEngine;

beforeEach(() => {
  vi.clearAllMocks();
  engine = new FakeEngine();
  vi.stubGlobal("fetch", engine.fetch);
  prisma.enginePerson.findFirst.mockImplementation(
    (async ({ where }: { where: { userId: string } }) =>
      people[where.userId] ?? null) as never,
  );
  prisma.oauthClient.findUnique.mockResolvedValue({
    name: "Test AI app",
  } as never);
  vi.mocked(listProjectsFor).mockResolvedValue([]);
});

const base = {
  question: "Which plan?",
  options: [
    { text: "Alpha", guess: 70 },
    { text: "Beta", guess: 30 },
  ],
  recommended: "a" as const,
};
function ask(userId = "anna", args: Record<string, unknown> = {}) {
  return askQuestionForMcp({
    userId,
    clientId: "client",
    args: { ...base, ...args },
    logger,
  });
}
function answer(
  id: string,
  choice = "a",
  userId = "anna",
  extra: Record<string, unknown> = {},
) {
  return answerQuestionForMcp({
    userId,
    args: { id, choice, ...extra },
    logger,
  });
}
function search(userId = "anna", args: Record<string, unknown> = {}) {
  return searchDecisionsForMcp({ userId, args, logger });
}
function remove(id: string, userId = "anna") {
  return deleteDecisionForMcp({ userId, args: { id }, logger });
}
async function made(userId = "anna", args: Record<string, unknown> = {}) {
  const result = await ask(userId, args);
  return result.id as string;
}
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e) => e,
  );
  expect(error).toBeInstanceOf(WorkflowToolError);
  return (error as Error).message;
}
function force(
  status: number,
  code: string,
  match: (request: { path: string; method: string }) => boolean = () => true,
) {
  engine.forced.push({ status, code, match });
}

describe("decision tools", () => {
  it("one app asks and answers and another app of the person finds it", async () => {
    const id = await made();
    await answer(id);
    prisma.oauthClient.findUnique.mockResolvedValue({
      name: "Second AI app",
    } as never);
    const result = await search("anna", { id });
    expect(result.decisions[0]).toMatchObject({
      ref: id,
      answer: { choice: "a" },
      app: "Test AI app",
    });
  });

  it("formats choices, estimates, clamped guesses and replacement ids", async () => {
    const result = await ask("anna", {
      options: [
        { text: "Alpha", guess: 70.6 },
        { text: "Beta", guess: 140 },
      ],
    });
    expect(result.text).toContain(result.id);
    expect(result.text).toContain("a: Alpha (71%) (recommended)");
    expect(result.text).toContain("b: Beta (100%)");
    expect(result.text).toContain("d: your own words");
    expect(result.text).toContain("The percentages are estimates.");
    engine.questions.estimate = false;
    expect((await ask()).text).not.toContain("The percentages are estimates.");
    const replacement = await made();
    engine.questions.replace(result.id, replacement);
    expect((await search("anna", { id: result.id })).decisions[0].newerId).toBe(
      replacement,
    );
  });

  it("returns an earlier decision, similar decisions and all optional create fields", async () => {
    const earlier = await made();
    engine.questions.setAnswered(earlier);
    const similar = await made();
    engine.questions.setAnswered(similar);
    engine.questions.asked = false;
    engine.questions.similar = [earlier, similar];
    const result = await ask("anna", {
      again: true,
      lasting: false,
      topic: "Planning",
      replaces: earlier,
    });
    expect(result.text).toContain(earlier);
    expect(result.text).toContain("Don't ask again");
    expect(result.similar[0].ref).toBe(similar);
    const body = engine.requests
      .filter((r) => r.path === "/v1/questions")
      .at(-1)?.body;
    expect(body).toMatchObject({
      again: true,
      lasting: false,
      topic: "Planning",
      replaces: earlier,
    });
  });

  it("sends a project and every search filter", async () => {
    vi.mocked(listProjectsFor).mockResolvedValue([
      { id: "project-1", name: "Alpha Team" } as never,
    ]);
    const subject = {
      id: "project-1",
      orgId: "o1",
      ownerId: "p-anna",
      name: "Alpha Team",
      type: "project" as const,
      archived: false,
      members: new Map([["p-anna", "owner"]]),
    };
    engine.projects.subjects.set(subject.id, subject);
    await ask("anna", { project: "alpha team" });
    await search("anna", {
      text: "plan",
      state: "open",
      topic: "Planning",
      project: "ALPHA TEAM",
    });
    expect(
      engine.requests.filter((r) => r.path === "/v1/questions")[0].body
        .subject_id,
    ).toBe("project-1");
    expect(
      engine.requests.find((r) => r.path === "/v1/questions/search")?.body,
    ).toMatchObject({
      text: "plan",
      state: "open",
      topic: "Planning",
      subject_id: "project-1",
      limit: 20,
    });
  });

  it("marks stored text and content written by others", async () => {
    const id = await made();
    expect((await search("anna", { id })).notices[0]).toContain("content");
    const subject = {
      id: "project-1",
      orgId: "o1",
      ownerId: "p-anna",
      name: "Alpha Team",
      type: "project" as const,
      archived: false,
      members: new Map([
        ["p-anna", "owner"],
        ["p-ben", "member"],
      ]),
    };
    engine.projects.subjects.set(subject.id, subject);
    engine.questions.share(id, subject.id);
    const colleague = await search("ben", { id });
    expect(colleague.notices).toHaveLength(2);
    expect(colleague.decisions[0].options[0].percent).toBeNull();
    expect(colleague.decisions[0].mine).toBe(false);
  });

  it("changes a to b and back to a without replaying an old request", async () => {
    const id = await made();
    await answer(id, "a");
    await answer(id, "b");
    expect((await answer(id, "a")).question.answer?.choice).toBe("a");
    const requests = engine.requests.filter((r) => r.path.endsWith("/answer"));
    expect(new Set(requests.map((r) => r.body.request_id)).size).toBe(3);
  });

  it("rejects a reused request id with another ref or body without changing anything", async () => {
    const subject = { personId: "p-anna", orgId: "o1" };
    const made = await askQuestion(subject, {
      request_id: "create-request",
      ...base,
      app: "Test AI app",
    });
    const first = await answerQuestion(subject, made.question.ref, {
      choice: "a",
      request_id: "answer-request",
    });
    await expect(
      answerQuestion(subject, made.question.ref, {
        choice: "b",
        request_id: "answer-request",
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "request_reused",
    });
    expect(
      (await search("anna", { id: made.question.ref })).decisions[0],
    ).toMatchObject(first);
    await expect(
      askQuestion(subject, {
        request_id: "create-request",
        ...base,
        question: "Another question?",
        app: "Test AI app",
      }),
    ).rejects.toMatchObject({ status: 409, code: "request_reused" });
    expect(
      await askQuestion(subject, {
        request_id: "create-request",
        ...base,
        app: "Test AI app",
      }),
    ).toMatchObject({
      asked: made.asked,
      question: { ref: made.question.ref, answer: { choice: "a" } },
      similar: made.similar,
    });
    force(409, "request_reused");
    expect(await refusal(ask())).toContain("request was already used");
  });

  it.each([
    "ask",
    "answer",
    "delete",
  ])("recovers a lost %s answer once", async (kind) => {
    const id = await made();
    engine.questions.loseNextQuestionAnswer = true;
    if (kind === "ask") expect((await ask()).id).toMatch(/^[0-9A-Z]{7}$/);
    if (kind === "answer")
      expect((await answer(id)).question.answer?.choice).toBe("a");
    if (kind === "delete")
      expect(await remove(id)).toMatchObject({ removed: true });
  });

  it("uses the same refusal for another person's, deleted and unknown ids", async () => {
    const id = await made();
    const gone = await made();
    await remove(gone);
    for (const ref of [id, gone, "ABCDEFG"]) {
      const messages = [
        await refusal(search("ben", { id: ref })),
        await refusal(answer(ref, "a", "ben")),
        await refusal(remove(ref, "ben")),
      ];
      expect(new Set(messages).size).toBe(1);
      expect(messages[0]).toContain("no such decision");
    }
    expect(await refusal(ask("anna", { replaces: "ABCDEFG" }))).toContain(
      "replaced decision",
    );
  });

  it("a colleague can read a shared decision but cannot answer or delete it", async () => {
    const id = await made();
    engine.questions.setAnswered(id);
    const subject = {
      id: "project-1",
      orgId: "o1",
      ownerId: "p-anna",
      name: "Alpha Team",
      type: "project" as const,
      archived: false,
      members: new Map([
        ["p-anna", "owner"],
        ["p-ben", "member"],
      ]),
    };
    engine.projects.subjects.set(subject.id, subject);
    engine.questions.share(id, subject.id);
    const read = await search("ben", { id });
    expect(read.decisions[0].answer?.reason).toBeNull();
    expect(
      read.decisions[0].options.every(
        (option: { percent: number | null }) => option.percent === null,
      ),
    ).toBe(true);
    expect(await refusal(answer(id, "a", "ben"))).toContain("no such decision");
    expect(await refusal(remove(id, "ben"))).toContain("no such decision");
  });

  it("normalizes lower case and ambiguous id letters, including replaces", async () => {
    const id = await made();
    const mistyped = id.toLowerCase().replace(/0/g, "o").replace(/1/g, "i");
    expect((await search("anna", { id: mistyped })).decisions[0].ref).toBe(id);
    engine.questions.setAnswered(id);
    const replacement = await made("anna", { replaces: mistyped });
    expect(engine.questions.questions.get(replacement)?.replaces).toBe(id);
  });

  it.each([
    ["question", 500],
    ["option", 300],
    ["topic", 60],
    ["words", 2000],
    ["reason", 2000],
    ["search", 500],
  ])("checks %s length, emoji and invalid characters by field name", async (field, limit) => {
    const valid = "😀".repeat(limit);
    if (field === "question")
      expect((await ask("anna", { question: valid })).id).toBeTruthy();
    if (field === "option")
      expect(
        (
          await ask("anna", {
            options: [
              { text: valid, guess: 1 },
              { text: "B", guess: 2 },
            ],
          })
        ).id,
      ).toBeTruthy();
    if (field === "topic")
      expect((await ask("anna", { topic: valid })).id).toBeTruthy();
    if (field === "search")
      expect((await search("anna", { text: valid })).decisions).toEqual([]);
    if (field === "words" || field === "reason") {
      const id = await made();
      expect(
        (
          await answer(id, field === "words" ? "d" : "a", "anna", {
            [field]: valid,
          })
        ).question.ref,
      ).toBe(id);
    }
    const name =
      field === "option"
        ? "options[0].text"
        : field === "search"
          ? "text"
          : field;
    for (const bad of [
      "x".repeat(limit + 1),
      "bad\u0000text",
      "bad\uD800text",
    ]) {
      const args =
        field === "option"
          ? {
              options: [
                { text: bad, guess: 1 },
                { text: "B", guess: 2 },
              ],
            }
          : { [field === "search" ? "text" : field]: bad };
      const promise =
        field === "search"
          ? search("anna", args)
          : field === "words" || field === "reason"
            ? answer("ABCDEFG", field === "words" ? "d" : "a", "anna", args)
            : ask("anna", args);
      expect(await refusal(promise)).toContain(name);
    }
  });

  it("refuses malformed input before a call and omits blank optional fields", async () => {
    for (const args of [
      { question: " " },
      { options: [{ text: "One", guess: 1 }] },
      { options: Array.from({ length: 4 }, () => ({ text: "One", guess: 1 })) },
      { recommended: "c" },
    ])
      expect(await refusal(ask("anna", args))).toBeTruthy();
    expect(await refusal(answer("ABCDEFG", "d"))).toContain("words");
    expect(
      engine.requests.filter((r) => r.path.startsWith("/v1/questions")),
    ).toEqual([]);
    await ask("anna", { topic: "  ", project: "  " });
    const body = engine.requests.find((r) => r.path === "/v1/questions")?.body;
    expect(body).not.toHaveProperty("topic");
    expect(body).not.toHaveProperty("subject_id");
  });

  it("cuts a long app name without splitting an emoji", async () => {
    prisma.oauthClient.findUnique.mockResolvedValue({
      name: `${"a".repeat(127)}😀tail`,
    } as never);
    expect((await ask()).id).toBeTruthy();
    expect(
      engine.requests.find((r) => r.path === "/v1/questions")?.body.app,
    ).toBe("a".repeat(127));
  });

  it("handles setting up, person forbidden and unavailable decisions", async () => {
    prisma.enginePerson.findFirst.mockResolvedValue(null);
    expect((await search()).decisions).toEqual([]);
    expect(await refusal(ask())).toContain("still setting up");
    prisma.enginePerson.findFirst.mockResolvedValue(people.anna as never);
    engine.questions.unknownPeople.add("p-anna");
    expect(await refusal(search())).toContain("still setting up");
    force(404, "not_found", (r) => r.path === "/v1/questions/search");
    expect(await refusal(search())).toContain("aren't available yet");
  });

  it("maps answer, cursor, generic 400 and conflict refusals", async () => {
    const id = await made();
    force(400, "invalid_question-answer");
    expect(await refusal(answer(id))).toContain("answer could not be accepted");
    engine.forced = [];
    force(400, "unknown", (r) => r.path === "/v1/questions/search");
    expect(await refusal(search("anna", { cursor: "bad" }))).toContain(
      "question or search",
    );
    engine.forced = [];
    force(400, "invalid_cursor");
    expect(await refusal(search("anna", { cursor: "bad" }))).toContain(
      "without the cursor",
    );
    for (const [code, sentence] of [
      ["replaced", "already been replaced"],
      ["not_answered", "answered first"],
      ["request_deleted", "was deleted"],
    ] as const) {
      engine.forced = [];
      force(409, code);
      expect(await refusal(ask())).toContain(sentence);
    }
    engine.forced = [];
    force(503, "storage_unavailable");
    expect(await refusal(search())).toContain("can't be reached");
  });

  it("handles unknown and ambiguous projects and people without organizations", async () => {
    expect(await refusal(ask("anna", { project: "Missing" }))).toContain(
      "wasn't found",
    );
    vi.mocked(listProjectsFor).mockResolvedValue([
      { id: "1", name: "Same" } as never,
      { id: "2", name: "same" } as never,
    ]);
    expect(await refusal(ask("anna", { project: "Same" }))).toContain(
      "More than one",
    );
    vi.mocked(listProjectsFor).mockResolvedValue([]);
    expect((await ask()).id).toBeTruthy();
    expect((await search()).decisions).toHaveLength(1);
  });

  it("pages with a cursor and includes both score forms or no failed score", async () => {
    for (let i = 0; i < 21; i++)
      await made("anna", { question: `Choice ${i}` });
    const first = await search();
    expect(first.decisions).toHaveLength(20);
    expect(first.nextCursor).toBe("20");
    expect(first.score).toContain("until you have answered 10 questions");
    expect(
      (await search("anna", { cursor: first.nextCursor })).decisions,
    ).toHaveLength(1);
    engine.questions.score = {
      answered: 20,
      recommended_taken: 14,
      hit_percent: 70,
      enough: true,
      topics: [],
    };
    expect((await search()).score).toBe(
      "You took the recommendation 14 of 20 times (70%)",
    );
    force(503, "storage_unavailable", (r) => r.path === "/v1/questions/score");
    expect((await search()).score).toBeUndefined();
  });

  it("never logs saved text or ids", async () => {
    const id = await made("anna", {
      question: "Private made-up choice",
      topic: "Private topic",
    });
    await answer(id, "d", "anna", {
      words: "Private words",
      reason: "Private reason",
    });
    await search("anna", { id });
    const calls = [
      ...vi.mocked(logger.info).mock.calls,
      ...vi.mocked(logger.warn).mock.calls,
    ];
    const logged = JSON.stringify(calls);
    for (const privateText of [
      id,
      "Private made-up choice",
      "Private topic",
      "Private words",
      "Private reason",
    ])
      expect(logged).not.toContain(privateText);
  });
});
