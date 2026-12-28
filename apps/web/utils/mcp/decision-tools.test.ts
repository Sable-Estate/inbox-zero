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
    const count = engine.questions.questions.size;
    const replacements = [
      await refusal(ask("ben", { replaces: id })),
      await refusal(ask("anna", { replaces: gone })),
      await refusal(ask("anna", { replaces: "ABCDEFG" })),
    ];
    expect(new Set(replacements).size).toBe(1);
    expect(replacements[0]).toContain("replaced decision");
    expect(engine.questions.questions.size).toBe(count);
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
    engine.questions.nextRef = "0A1B2C3";
    const id = await made();
    for (const mistyped of ["OAIB2C3", "OALB2C3", "oaib2c3", "oalb2c3"]) {
      expect((await search("anna", { id: mistyped })).decisions[0].ref).toBe(
        id,
      );
      engine.questions.setAnswered(id);
      const replacement = await made("anna", { replaces: mistyped });
      expect(engine.questions.questions.get(replacement)?.replaces).toBe(id);
    }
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
    for (const args of [{}, { text: "plan", topic: "Planning", cursor: "0" }])
      expect(await search("anna", args)).toMatchObject({
        decisions: [],
        nextCursor: null,
        notices: [],
        message: expect.stringContaining("still setting up"),
      });
    expect(await refusal(search("anna", { id: "ABCDEFG" }))).toContain(
      "still setting up",
    );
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

  it("uses all four tools without an organization", async () => {
    const actual = await vi.importActual<
      typeof import("@/utils/projects/read")
    >("@/utils/projects/read");
    vi.mocked(listProjectsFor).mockImplementation(actual.listProjectsFor);
    prisma.$queryRaw.mockResolvedValue([]);
    const id = await made();
    await answer(id);
    expect((await search("anna", { id })).decisions[0].ref).toBe(id);
    expect(await remove(id)).toMatchObject({ removed: true });
  });

  it("refuses projects without an organization before calling question routes", async () => {
    const actual = await vi.importActual<
      typeof import("@/utils/projects/read")
    >("@/utils/projects/read");
    vi.mocked(listProjectsFor).mockImplementation(actual.listProjectsFor);
    prisma.$queryRaw.mockResolvedValue([]);
    for (const promise of [
      ask("anna", { project: "Alpha Team" }),
      search("anna", { project: "Alpha Team" }),
    ])
      expect(await refusal(promise)).toContain("project isn't available");
    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(
      engine.requests.filter((r) => r.path.startsWith("/v1/questions")),
    ).toEqual([]);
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

describe("fake question request precedence", () => {
  const claim = { sub: "p-anna", org: "o1" };

  function direct(method: string, path: string, body?: unknown) {
    const response = engine.questions.route(method, path, body, claim);
    expect(response).not.toBeNull();
    return Promise.resolve(response as Response);
  }
  function directCreate(args: Record<string, unknown> = {}) {
    return direct("POST", "/v1/questions", {
      request_id: "create-request",
      ...base,
      app: "Test AI app",
      ...args,
    });
  }
  function directAnswer(ref: string, args: Record<string, unknown> = {}) {
    return direct("POST", `/v1/questions/${ref}/answer`, {
      choice: "a",
      request_id: "answer-request",
      ...args,
    });
  }
  async function directRefusal(
    run: () => Promise<Response>,
    status: number,
    code: string,
  ) {
    const before = JSON.stringify([...engine.questions.questions]);
    const response = await run();
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(JSON.stringify([...engine.questions.questions])).toBe(before);
  }

  it("validates create bodies, recommendations and membership", async () => {
    await directRefusal(
      () => directCreate({ question: "" }),
      400,
      "invalid_question-create",
    );
    await directRefusal(
      () => directCreate({ recommended: "c" }),
      400,
      "invalid_question-create",
    );
    await directRefusal(
      () => directCreate({ subject_id: "not-a-member" }),
      404,
      "not_found",
    );
  });

  it("puts deleted create receipts before membership and body comparison", async () => {
    const response = await directCreate();
    const { question } = await response.json();
    await direct("DELETE", `/v1/questions/${question.ref}`);
    await directRefusal(
      () => directCreate({ question: "" }),
      400,
      "invalid_question-create",
    );
    await directRefusal(
      () => directCreate({ question: "Different", subject_id: "not-a-member" }),
      409,
      "request_deleted",
    );
  });

  it("puts create membership and receipt comparison in order", async () => {
    await directCreate();
    await directRefusal(
      () => directCreate({ subject_id: "not-a-member" }),
      404,
      "not_found",
    );
    await directRefusal(
      () => directCreate({ replaces: "ABCDEFG" }),
      409,
      "request_reused",
    );
    await directRefusal(
      () => directCreate({ question: "Different" }),
      409,
      "request_reused",
    );
  });

  it("replays a create receipt without deleted similar questions", async () => {
    const similarResponse = await directCreate({
      request_id: "similar-request",
    });
    const { question: similar } = await similarResponse.json();
    const response = await directCreate();
    const made = await response.json();
    engine.questions.similar = [similar.ref];
    const secondResponse = await directCreate({ request_id: "second-request" });
    const second = await secondResponse.json();
    await direct("DELETE", `/v1/questions/${similar.ref}`);
    const repeat = await (
      await directCreate({ request_id: "second-request" })
    ).json();
    expect(repeat).toMatchObject({
      asked: second.asked,
      question: { ref: second.question.ref },
      similar: [],
    });
    expect(made.question.ref).not.toBe(second.question.ref);
  });

  it("compares create receipts after defaults and ref normalization", async () => {
    const earlierResponse = await directCreate({
      request_id: "earlier-request",
    });
    const { question: earlier } = await earlierResponse.json();
    await directAnswer(earlier.ref, { request_id: "earlier-answer" });
    const response = await directCreate({ replaces: earlier.ref });
    const first = await response.json();
    const repeat = await (
      await directCreate({
        lasting: true,
        again: false,
        replaces: earlier.ref.toLowerCase(),
      })
    ).json();
    expect(repeat).toMatchObject({
      asked: first.asked,
      question: { ref: first.question.ref },
      similar: first.similar,
    });
  });

  it("puts answer existence and schema before replacement and receipts", async () => {
    const response = await directCreate();
    const { question } = await response.json();
    await directAnswer(question.ref);
    await direct("DELETE", `/v1/questions/${question.ref}`);
    await directRefusal(
      () => directAnswer(question.ref, { choice: "invalid" }),
      404,
      "not_found",
    );
    const oldResponse = await directCreate({ request_id: "old-request" });
    const { question: old } = await oldResponse.json();
    await directAnswer(old.ref, { request_id: "old-answer" });
    await directCreate({
      request_id: "replacement-request",
      replaces: old.ref,
    });
    await directRefusal(
      () =>
        directAnswer(old.ref, { choice: "invalid", request_id: "old-answer" }),
      400,
      "invalid_question-answer",
    );
    await directRefusal(
      () => directAnswer(old.ref, { request_id: "old-answer" }),
      409,
      "replaced",
    );
  });

  it("puts deleted answer receipts before answer content and other refs", async () => {
    const response = await directCreate();
    const { question } = await response.json();
    await directAnswer(question.ref);
    await direct("DELETE", `/v1/questions/${question.ref}`);
    const openResponse = await directCreate({ request_id: "open-request" });
    const { question: open } = await openResponse.json();
    await directRefusal(
      () => directAnswer(open.ref, { choice: "own" }),
      409,
      "request_deleted",
    );
  });

  it("checks answer content before reused ids and other questions", async () => {
    const response = await directCreate();
    const { question } = await response.json();
    await directAnswer(question.ref);
    await directRefusal(
      () => directAnswer(question.ref, { choice: "c" }),
      409,
      "request_reused",
    );
    const otherResponse = await directCreate({ request_id: "other-request" });
    const { question: other } = await otherResponse.json();
    await directRefusal(
      () => directAnswer(other.ref, { choice: "own" }),
      409,
      "request_reused",
    );
    await directRefusal(() => directAnswer(other.ref), 409, "request_reused");
  });

  it("returns the current question for an identical answer receipt", async () => {
    const response = await directCreate();
    const { question } = await response.json();
    await directAnswer(question.ref);
    engine.questions.questions.get(question.ref)!.topic = "Changed";
    const repeat = await (await directAnswer(question.ref)).json();
    expect(repeat).toMatchObject({ ref: question.ref, topic: "Changed" });
  });
});
