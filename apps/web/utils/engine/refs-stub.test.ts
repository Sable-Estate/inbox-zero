import { describe, expect, it, vi } from "vitest";

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const stub = {
  url: process.env.ENGINE_STUB_URL,
  serviceKey: process.env.ENGINE_STUB_SERVICE_KEY,
  claimKey: process.env.ENGINE_STUB_CLAIM_KEY,
};
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: process.env.ENGINE_STUB_URL,
    ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
    ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  },
}));

import { createRefs } from "@/utils/engine/client";
import { refsCreateResponseSchema } from "@/utils/refs/contract";

const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `p-${run}`, orgId: `o-${run}` };
const other = { personId: `p2-${run}`, orgId: `o2-${run}` };

describe.skipIf(!stub.url)("refs against the engine stand-in", () => {
  it("gives both kinds a short id in the contract shape", async () => {
    const answer = refsCreateResponseSchema.parse(
      await createRefs(person, {
        items: [
          { kind: "output", target_id: `out-${run}` },
          { kind: "rule", target_id: `rule-${run}` },
        ],
      }),
    );
    expect(answer.refs.map((ref) => ref.kind)).toEqual(["output", "rule"]);
    expect(answer.refs.map((ref) => ref.target_id)).toEqual([
      `out-${run}`,
      `rule-${run}`,
    ]);
    for (const ref of answer.refs) {
      expect(ref.ref).toMatch(/^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{7}$/);
    }
  });

  it("answers the same id when the same thing is asked twice", async () => {
    const first = refsCreateResponseSchema.parse(
      await createRefs(person, {
        items: [{ kind: "output", target_id: `repeat-${run}` }],
      }),
    );
    const second = refsCreateResponseSchema.parse(
      await createRefs(person, {
        items: [{ kind: "output", target_id: `repeat-${run}` }],
      }),
    );
    expect(second.refs[0].ref).toBe(first.refs[0].ref);
    expect(second.refs[0].created_at).toBe(first.refs[0].created_at);
  });

  it("gives another person their own id for the same thing", async () => {
    const mine = refsCreateResponseSchema.parse(
      await createRefs(person, {
        items: [{ kind: "rule", target_id: `shared-name-${run}` }],
      }),
    );
    const theirs = refsCreateResponseSchema.parse(
      await createRefs(other, {
        items: [{ kind: "rule", target_id: `shared-name-${run}` }],
      }),
    );
    expect(theirs.refs[0].ref).not.toBe(mine.refs[0].ref);
  });
});
