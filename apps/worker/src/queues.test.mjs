import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_QUEUES, getWorkerQueues } from "./queues.mjs";

test("uses the complete default queue list", () => {
  assert.equal(getWorkerQueues(), DEFAULT_QUEUES);
  assert.ok(DEFAULT_QUEUES.length > 0);
});

test("parses configured queues and concurrency", () => {
  assert.deepEqual(getWorkerQueues(" custom:4, other ,third:invalid,,"), [
    { name: "custom", concurrency: 4 },
    { name: "other", concurrency: 1 },
    { name: "third", concurrency: 1 },
  ]);
});
