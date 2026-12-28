import { describe, expect, it, vi } from "vitest";

const stub = { url: process.env.ENGINE_STUB_URL };
const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `qp-${run}`, orgId: `qo-${run}` };
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: process.env.ENGINE_STUB_URL,
    ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
    ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  },
}));

import {
  answerQuestion,
  askQuestion,
  deleteQuestion,
  ingest,
  questionScore,
  readQuestion,
  searchQuestions,
} from "@/utils/engine/client";
import {
  createQuestionResponseSchema,
  deleteQuestionResponseSchema,
  engineQuestionSchema,
  questionScoreResponseSchema,
  searchQuestionsResponseSchema,
} from "@/utils/engine/question-schemas";

const create = (question: string, requestId: string, replaces?: string) => ({
  request_id: requestId,
  question,
  options: [
    { text: "First", guess: 70 },
    { text: "Second", guess: 30 },
  ],
  recommended: "a" as const,
  app: "Stub test",
  ...(replaces ? { replaces } : {}),
});

describe.skipIf(!stub.url)("questions against the engine stand-in", () => {
  it("creates, answers, finds, replaces, scores and deletes a decision", async () => {
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: `qc-${run}`,
      source: "gmail",
      epoch: `qe-${run}`,
      batch_id: `qb-${run}`,
      items: [],
    });
    const made = createQuestionResponseSchema.parse(
      await askQuestion(person, create(`Choose ${run}`, `qr1-${run}`)),
    );
    const answered = engineQuestionSchema.parse(
      await answerQuestion(person, made.question.ref, {
        choice: "a",
        reason: "Made-up reason",
        request_id: `qr2-${run}`,
      }),
    );
    expect(answered.answer?.choice).toBe("a");

    await askQuestion(person, create(`Choose ${run} on Fridays`, `qr3-${run}`));
    const earlier = createQuestionResponseSchema.parse(
      await askQuestion(person, create(`Choose ${run}`, `qr4-${run}`)),
    );
    expect(earlier.asked).toBe(false);
    expect(earlier.question.ref).toBe(made.question.ref);
    expect(earlier.similar.map((question) => question.question)).toContain(
      `Choose ${run} on Fridays`,
    );
    expect(earlier.similar.map((question) => question.ref)).not.toContain(
      made.question.ref,
    );

    const replacement = createQuestionResponseSchema.parse(
      await askQuestion(
        person,
        create(`Replacement ${run}`, `qr5-${run}`, made.question.ref),
      ),
    );
    expect(replacement.question.replaces).toBe(made.question.ref);
    const found = searchQuestionsResponseSchema.parse(
      await searchQuestions(person, { text: `Replacement ${run}` }),
    );
    expect(found.questions.map((question) => question.ref)).toContain(
      replacement.question.ref,
    );
    expect(
      engineQuestionSchema.parse(
        await readQuestion(person, replacement.question.ref),
      ).state,
    ).toBe("open");
    expect(
      questionScoreResponseSchema.parse(await questionScore(person)).answered,
    ).toBeGreaterThan(0);
    expect(
      deleteQuestionResponseSchema.parse(
        await deleteQuestion(person, replacement.question.ref),
      ),
    ).toEqual({ removed: true });

    const deleted = createQuestionResponseSchema.parse(
      await askQuestion(person, create(`Deleted ${run}`, `qr6-${run}`)),
    );
    await answerQuestion(person, deleted.question.ref, {
      choice: "a",
      request_id: `qr7-${run}`,
    });
    await deleteQuestion(person, deleted.question.ref);
    await expect(
      answerQuestion(person, deleted.question.ref, {
        choice: "a",
        request_id: `qr7-${run}`,
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    const open = createQuestionResponseSchema.parse(
      await askQuestion(person, create(`Open ${run}`, `qr8-${run}`)),
    );
    await expect(
      answerQuestion(person, open.question.ref, {
        choice: "a",
        request_id: `qr7-${run}`,
      }),
    ).rejects.toMatchObject({ status: 409, code: "request_deleted" });
  });
});
