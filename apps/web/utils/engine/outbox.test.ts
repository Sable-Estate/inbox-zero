import { describe, expect, it, vi } from "vitest";

vi.mock("@/utils/prisma", () => ({ default: {} }));
vi.mock("@/env", () => ({ env: {} }));

import { EngineHttpError } from "@/utils/engine/client";
import { classifyAnswer, retryDelayMs } from "@/utils/engine/outbox";

const answer = (status: number, code = "x") =>
  new EngineHttpError(status, code);

describe("what each engine answer means for a queued row", () => {
  it.each([
    ["batch", null, { action: "done" }],
    [
      "batch",
      answer(400, "invalid_ingest"),
      { action: "park", code: "invalid_ingest" },
    ],
    [
      "batch",
      answer(409, "batch_reused"),
      { action: "park", code: "batch_reused" },
    ],
    ["batch", answer(409, "retired_epoch"), { action: "drop" }],
    ["batch", answer(409, "connection_removed"), { action: "drop" }],
    ["batch", answer(409, "person_removed"), { action: "drop" }],
    [
      "batch",
      answer(413, "body_too_large"),
      { action: "park", code: "body_too_large" },
    ],
    ["batch", answer(401), { action: "pause" }],
    ["batch", answer(403), { action: "pause" }],
    ["batch", answer(503, "storage_unavailable"), { action: "retry" }],
    ["batch", answer(500), { action: "retry" }],
    ["batch", answer(404), { action: "retry" }],
    ["batch", answer(0, "timeout"), { action: "retry" }],
    [
      "remove_connection",
      answer(409, "connection_removed"),
      { action: "done" },
    ],
    ["remove_person", answer(404), { action: "done" }],
    ["remove_person", answer(401), { action: "pause" }],
    ["remove_person", answer(403, "person_forbidden"), { action: "done" }],
    ["batch", answer(403, "person_forbidden"), { action: "pause" }],
    ["remove_connection", answer(503), { action: "retry" }],
    ["remove_connection", answer(400, "bad_request"), { action: "retry" }],
    ["remove_person", answer(400, "bad_request"), { action: "retry" }],
  ] as const)("%s %s", (kind, error, expected) => {
    expect(classifyAnswer(kind, error)).toEqual(expected);
  });

  it("waits longer after each failure, from seconds up to an hour", () => {
    expect(retryDelayMs(1)).toBe(5000);
    expect(retryDelayMs(2)).toBe(10_000);
    expect(retryDelayMs(5)).toBe(80_000);
    expect(retryDelayMs(30)).toBe(60 * 60 * 1000);
  });
});
