import { z } from "zod";

export const QUESTION_TEXT_LIMIT = 500;
export const QUESTION_OPTION_LIMIT = 300;
export const QUESTION_WORDS_LIMIT = 2000;
export const QUESTION_REASON_LIMIT = 2000;
export const QUESTION_TOPIC_LIMIT = 60;
export const QUESTION_SEARCH_LIMIT = 500;
export const QUESTION_REQUEST_ID_LIMIT = 256;
export const QUESTION_SUBJECT_ID_LIMIT = 256;
export const QUESTION_APP_LIMIT = 128;
export const QUESTION_CURSOR_LIMIT = 8192;
export const DECISIONS_ENOUGH_ANSWERS = 10;

export const questionRefSchema = z
  .string()
  .regex(/^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{7}$/);

export const questionOptionSchema = z.strictObject({
  letter: z.enum(["a", "b", "c"]),
  text: z.string(),
  percent: z.number().nullable(),
  recommended: z.boolean(),
});

export const questionAnswerSchema = z.strictObject({
  choice: z.enum(["a", "b", "c", "own"]),
  words: z.string().nullable(),
  reason: z.string().nullable(),
  date: z.string(),
});

export const engineQuestionSchema = z.strictObject({
  ref: questionRefSchema,
  state: z.enum(["open", "answered", "replaced"]),
  question: z.string(),
  topic: z.string().nullable(),
  options: z.array(questionOptionSchema),
  estimate: z.boolean(),
  answer: questionAnswerSchema.nullable(),
  lasting: z.boolean(),
  shared: z.boolean(),
  subject_id: z.string().nullable(),
  app: z.string(),
  created_at: z.string(),
  replaces: z.string().nullable(),
  replaced_by: z.string().nullable(),
  mine: z.boolean(),
  change: z.string().nullable(),
});

export const createQuestionResponseSchema = z.strictObject({
  question: engineQuestionSchema,
  asked: z.boolean(),
  similar: z.array(engineQuestionSchema),
});

export const searchQuestionsResponseSchema = z.strictObject({
  questions: z.array(engineQuestionSchema),
  next_cursor: z.string().nullable(),
});

export const questionScoreResponseSchema = z.strictObject({
  answered: z.number(),
  recommended_taken: z.number(),
  hit_percent: z.number().nullable(),
  enough: z.boolean(),
  topics: z.array(
    z.strictObject({
      topic: z.string(),
      answered: z.number(),
      recommended_taken: z.number(),
    }),
  ),
});

export const deleteQuestionResponseSchema = z.strictObject({
  removed: z.literal(true),
});

export type EngineQuestion = z.infer<typeof engineQuestionSchema>;
export type CreateQuestionResponse = z.infer<
  typeof createQuestionResponseSchema
>;
export type SearchQuestionsResponse = z.infer<
  typeof searchQuestionsResponseSchema
>;
export type QuestionScoreResponse = z.infer<typeof questionScoreResponseSchema>;
export type DeleteQuestionResponse = z.infer<
  typeof deleteQuestionResponseSchema
>;

export type CreateQuestionRequest = {
  request_id: string;
  question: string;
  options: { text: string; guess: number }[];
  recommended: "a" | "b" | "c";
  topic?: string;
  subject_id?: string;
  app: string;
  lasting?: boolean;
  replaces?: string;
  again?: boolean;
};

export type SearchQuestionsRequest = {
  text?: string;
  topic?: string;
  state?: "open" | "answered" | "replaced";
  subject_id?: string;
  limit?: number;
  cursor?: string;
};

export type AnswerQuestionRequest = {
  choice: "a" | "b" | "c" | "own";
  words?: string;
  reason?: string;
  request_id: string;
};
