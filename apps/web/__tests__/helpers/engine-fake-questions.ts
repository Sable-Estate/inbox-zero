import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FakeProjects } from "@/__tests__/helpers/engine-fake-projects";

const REFS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const invalidText = /^[^\uD800-\uDFFF]*$/u;
const text = (limit: number) =>
  z
    .string()
    .min(1)
    .refine(
      (value) =>
        [...value].length <= limit &&
        !value.includes("\0") &&
        invalidText.test(value),
    );
const optionalText = (limit: number) => text(limit).optional();
const createBody = z.strictObject({
  request_id: text(256),
  question: text(500),
  options: z
    .array(
      z.strictObject({ text: text(300), guess: z.number().min(0).max(100) }),
    )
    .min(2)
    .max(3),
  recommended: z.enum(["a", "b", "c"]),
  topic: optionalText(60),
  subject_id: optionalText(256),
  app: text(128),
  lasting: z.boolean().optional(),
  replaces: optionalText(256),
  again: z.boolean().optional(),
});
const searchBody = z.strictObject({
  text: optionalText(500),
  topic: optionalText(60),
  state: z.enum(["open", "answered", "replaced"]).optional(),
  subject_id: optionalText(256),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: text(8192).optional(),
});
const answerBody = z.strictObject({
  choice: z.enum(["a", "b", "c", "own"]),
  words: optionalText(2000),
  reason: optionalText(2000),
  request_id: text(256),
});

type Answer = {
  choice: "a" | "b" | "c" | "own";
  words: string | null;
  reason: string | null;
  date: string;
};
type Stored = {
  ref: string;
  owner: string;
  state: "open" | "answered" | "replaced";
  question: string;
  topic: string | null;
  options: {
    letter: "a" | "b" | "c";
    text: string;
    guess: number;
    recommended: boolean;
  }[];
  answer: Answer | null;
  lasting: boolean;
  shared: boolean;
  subject_id: string | null;
  app: string;
  created_at: string;
  replaces: string | null;
  replaced_by: string | null;
  change: string | null;
  sequence: number;
};
type Claim = { sub: string; org: string };
type Result = { status: number; body: unknown };
type CreateInput = z.infer<typeof createBody>;
type AnswerInput = z.infer<typeof answerBody>;
type Receipt =
  | {
      kind: "create";
      ref: string;
      body: CreateInput;
      asked: boolean;
      similar: string[];
    }
  | { kind: "answer"; ref: string; body: AnswerInput };

export class FakeQuestions {
  questions = new Map<string, Stored>();
  unknownPeople = new Set<string>();
  loseNextQuestionAnswer = false;
  asked = true;
  similar: string[] = [];
  score: unknown = null;
  estimate = true;
  nextRef: string | null = null;
  private readonly receipts = new Map<string, Receipt>();
  private sequence = 0;
  private readonly projects: FakeProjects;

  constructor(projects: FakeProjects) {
    this.projects = projects;
  }

  route(
    method: string,
    path: string,
    body: unknown,
    claim: Claim,
  ): Response | null {
    if (!path.startsWith("/v1/questions")) return null;
    const result = this.handle(method, path, body, claim);
    if (
      this.loseNextQuestionAnswer &&
      result.status === 200 &&
      method !== "GET"
    ) {
      this.loseNextQuestionAnswer = false;
      throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  }

  setAnswered(ref: string, choice: "a" | "b" | "c" | "own" = "a") {
    const question = this.questions.get(ref);
    if (!question) throw new Error("unknown fake question");
    question.state = "answered";
    question.answer = {
      choice,
      words: choice === "own" ? "Own answer" : null,
      reason: "Because",
      date: new Date().toISOString(),
    };
    question.change = randomUUID();
  }

  share(ref: string, subjectId: string) {
    const question = this.questions.get(ref);
    if (!question) throw new Error("unknown fake question");
    question.subject_id = subjectId;
    question.shared = true;
  }

  replace(oldRef: string, newRef: string) {
    const older = this.questions.get(oldRef);
    if (!older) throw new Error("unknown fake question");
    older.state = "replaced";
    older.replaced_by = newRef;
  }

  private handle(
    method: string,
    path: string,
    body: unknown,
    claim: Claim,
  ): Result {
    if (this.unknownPeople.has(claim.sub)) return fail(403, "person_forbidden");
    if (path === "/v1/questions/score") {
      if (method !== "GET") return fail(404, "not_found");
      return ok(this.score ?? this.calculateScore(claim.sub));
    }
    if (path === "/v1/questions/search") {
      if (method !== "POST") return fail(404, "not_found");
      return this.search(body, claim);
    }
    if (path === "/v1/questions") {
      if (method !== "POST") return fail(404, "not_found");
      return this.create(body, claim);
    }
    const match = path.match(/^\/v1\/questions\/([^/]+)(\/answer)?$/);
    if (!match) return fail(404, "not_found");
    const ref = decodeURIComponent(match[1]).toUpperCase();
    const question = this.questions.get(ref);
    if (!question || !this.canRead(question, claim))
      return fail(404, "not_found");
    const owner = question.owner === claim.sub;
    if (match[2]) {
      if (method !== "POST" || !owner) return fail(404, "not_found");
      return this.answer(question, body, claim);
    }
    if (method === "GET") return ok(this.view(question, claim.sub));
    if (method === "DELETE") {
      if (!owner) return fail(404, "not_found");
      this.questions.delete(ref);
      return ok({ removed: true });
    }
    return fail(404, "not_found");
  }

  private create(body: unknown, claim: Claim): Result {
    const parsed = createBody.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_question-create");
    const input = {
      request_id: parsed.data.request_id,
      question: parsed.data.question,
      options: parsed.data.options,
      recommended: parsed.data.recommended,
      topic: parsed.data.topic,
      subject_id: parsed.data.subject_id,
      app: parsed.data.app,
      lasting: parsed.data.lasting ?? true,
      replaces: parsed.data.replaces?.toUpperCase(),
      again: parsed.data.again ?? false,
    };
    if (
      !input.options.some(
        (_option, index) => letter(index) === input.recommended,
      )
    )
      return fail(400, "invalid_question-create");
    const key = `${claim.sub}|create|${input.request_id}`;
    const receipt = this.receipts.get(key);
    if (receipt?.kind === "create") {
      const existing = this.questions.get(receipt.ref);
      if (!existing) return fail(409, "request_deleted");
      if (input.subject_id && !this.member(input.subject_id, claim))
        return fail(404, "not_found");
      if (JSON.stringify(receipt.body) !== JSON.stringify(input))
        return fail(409, "request_reused");
      return ok({
        question: this.view(existing, claim.sub),
        asked: receipt.asked,
        similar: this.questionsByRefs(receipt.similar, claim.sub),
      });
    }
    if (input.subject_id && !this.member(input.subject_id, claim))
      return fail(404, "not_found");
    if (!this.asked) {
      const earlier = this.questions.get(this.similar[0]);
      this.asked = true;
      if (earlier) {
        const similar = this.similarQuestions(earlier.ref, claim.sub);
        this.receipts.set(key, {
          kind: "create",
          ref: earlier.ref,
          body: input,
          asked: false,
          similar: similar.map((question) => question.ref),
        });
        return ok({
          question: this.view(earlier, claim.sub),
          asked: false,
          similar,
        });
      }
    }
    if (input.replaces) {
      const previous = this.questions.get(input.replaces.toUpperCase());
      if (!previous || previous.owner !== claim.sub)
        return fail(404, "not_found");
      if (previous.state === "replaced") return fail(409, "replaced");
      if (previous.state !== "answered") return fail(409, "not_answered");
    }
    const ref = this.newRef();
    const stored: Stored = {
      ref,
      owner: claim.sub,
      state: "open",
      question: input.question,
      topic: input.topic ?? null,
      options: input.options.map((option, index) => ({
        ...option,
        letter: letter(index),
        recommended: letter(index) === input.recommended,
      })),
      answer: null,
      lasting: input.lasting ?? true,
      shared: false,
      subject_id: input.subject_id ?? null,
      app: input.app,
      created_at: new Date(Date.now() + this.sequence).toISOString(),
      replaces: input.replaces?.toUpperCase() ?? null,
      replaced_by: null,
      change: null,
      sequence: this.sequence++,
    };
    this.questions.set(ref, stored);
    if (input.replaces) this.replace(input.replaces, ref);
    const similar = this.similarQuestions(ref, claim.sub);
    this.receipts.set(key, {
      kind: "create",
      ref,
      body: input,
      asked: this.asked,
      similar: similar.map((question) => question.ref),
    });
    const answer = {
      question: this.view(stored, claim.sub),
      asked: this.asked,
      similar,
    };
    if (!this.asked) this.asked = true;
    return ok(answer);
  }

  private answer(question: Stored, body: unknown, claim: Claim): Result {
    const parsed = answerBody.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_question-answer");
    const input = parsed.data;
    if (question.state === "replaced") return fail(409, "replaced");
    const key = `${claim.sub}|answer|${input.request_id}`;
    const receipt = this.receipts.get(key);
    if (receipt?.kind === "answer") {
      const existing = this.questions.get(receipt.ref);
      if (!existing) return fail(409, "request_deleted");
      if (
        receipt.ref !== question.ref ||
        JSON.stringify(receipt.body) !== JSON.stringify(input)
      )
        return fail(409, "request_reused");
      return ok(this.view(existing, claim.sub));
    }
    if (
      (input.choice !== "own" &&
        !question.options.some((o) => o.letter === input.choice)) ||
      (input.choice === "own" && !input.words)
    )
      return fail(400, "invalid_question-answer");
    question.answer = {
      choice: input.choice,
      words: input.words ?? null,
      reason: input.reason ?? null,
      date: new Date().toISOString(),
    };
    question.state = "answered";
    question.change = randomUUID();
    this.receipts.set(key, { kind: "answer", ref: question.ref, body: input });
    return ok(this.view(question, claim.sub));
  }

  private search(body: unknown, claim: Claim): Result {
    const parsed = searchBody.safeParse(body);
    if (!parsed.success) return fail(400, "invalid_question-search");
    const input = parsed.data;
    if (input.subject_id && !this.member(input.subject_id, claim))
      return fail(404, "not_found");
    const words = input.text ? foldWords(input.text) : [];
    const found = [...this.questions.values()].filter((question) => {
      if (!this.canRead(question, claim)) return false;
      if (input.state && question.state !== input.state) return false;
      if (input.topic && fold(question.topic ?? "") !== fold(input.topic))
        return false;
      if (input.subject_id && question.subject_id !== input.subject_id)
        return false;
      if (!input.text) return true;
      if (!words.length) return false;
      const owner = question.owner === claim.sub;
      const haystack = [
        question.question,
        question.topic ?? "",
        ...question.options.map((o) => o.text),
        question.answer?.words ?? "",
        ...(owner ? [question.answer?.reason ?? ""] : []),
      ].join(" ");
      const haystackWords = new Set(foldWords(haystack));
      return words.some((word) => haystackWords.has(word));
    });
    found.sort((a, b) => b.sequence - a.sequence || a.ref.localeCompare(b.ref));
    const offset = input.cursor ? Number(input.cursor) : 0;
    if (!Number.isInteger(offset) || offset < 0)
      return fail(400, "invalid_cursor");
    const limit = input.limit ?? 50;
    const page = found.slice(offset, offset + limit);
    return ok({
      questions: page.map((q) => this.view(q, claim.sub)),
      next_cursor:
        offset + limit < found.length ? String(offset + limit) : null,
    });
  }

  private calculateScore(person: string) {
    const answered = [...this.questions.values()].filter(
      (q) => q.owner === person && q.state === "answered" && q.answer,
    );
    const recommendedTaken = answered.filter((q) =>
      q.options.some((o) => o.recommended && o.letter === q.answer?.choice),
    ).length;
    return {
      answered: answered.length,
      recommended_taken: recommendedTaken,
      hit_percent: answered.length
        ? Math.round((recommendedTaken / answered.length) * 100)
        : null,
      enough: answered.length >= 10,
      topics: [],
    };
  }

  private similarQuestions(except: string, person: string) {
    return this.questionsByRefs(
      this.similar.filter((ref) => ref !== except),
      person,
    );
  }

  private questionsByRefs(refs: string[], person: string) {
    return refs
      .flatMap((ref) => {
        const question = this.questions.get(ref);
        return question && question.owner === person
          ? [this.view(question, person)]
          : [];
      })
      .slice(0, 5);
  }

  private view(question: Stored, person: string) {
    const owner = question.owner === person;
    const shared =
      question.shared &&
      question.subject_id !== null &&
      this.ownerStillMember(question);
    return {
      ref: question.ref,
      state: question.state,
      question: question.question,
      topic: question.topic,
      options: question.options.map((option) => ({
        letter: option.letter,
        text: option.text,
        percent: owner ? option.guess : null,
        recommended: option.recommended,
      })),
      estimate: this.estimate,
      answer: question.answer
        ? { ...question.answer, reason: owner ? question.answer.reason : null }
        : null,
      lasting: question.lasting,
      shared,
      subject_id: question.subject_id,
      app: question.app,
      created_at: question.created_at,
      replaces: owner ? question.replaces : null,
      replaced_by: owner ? question.replaced_by : null,
      mine: owner,
      change: owner ? question.change : null,
    };
  }

  private canRead(question: Stored, claim: Claim) {
    return (
      question.owner === claim.sub ||
      (question.shared &&
        question.subject_id !== null &&
        this.member(question.subject_id, claim) &&
        this.ownerStillMember(question))
    );
  }

  private ownerStillMember(question: Stored) {
    const subject = question.subject_id
      ? this.projects.subjects.get(question.subject_id)
      : null;
    return Boolean(subject?.members.has(question.owner));
  }

  private member(subjectId: string, claim: Claim) {
    const subject = this.projects.subjects.get(subjectId);
    return subject?.orgId === claim.org && subject.members.has(claim.sub);
  }

  private newRef() {
    if (this.nextRef) {
      const ref = this.nextRef;
      this.nextRef = null;
      return ref;
    }
    let ref = "";
    do {
      ref = Array.from(
        { length: 7 },
        () => REFS[Math.floor(Math.random() * REFS.length)],
      ).join("");
    } while (this.questions.has(ref));
    return ref;
  }
}

function fold(value: string) {
  return value.toLocaleLowerCase().normalize("NFKC");
}
function foldWords(value: string) {
  return fold(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}
function letter(index: number): "a" | "b" | "c" {
  return (["a", "b", "c"] as const)[index];
}
function ok(body: unknown): Result {
  return { status: 200, body };
}
function fail(status: number, code: string): Result {
  return { status, body: { error: { code, message: code } } };
}
