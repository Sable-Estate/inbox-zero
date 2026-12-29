import { describe, expect, it } from "vitest";
import { hashOutputRequestKey } from "./hash-request-key";

const base = {
  userId: "user_1",
  clientId: "client_1",
  title: "Weekly summary",
  text: "Here is the summary.",
  sources: [{ kind: "EMAIL", threadId: "t1" }],
};

describe("hashOutputRequestKey", () => {
  it("is deterministic for the same input", () => {
    expect(hashOutputRequestKey(base)).toBe(hashOutputRequestKey(base));
  });

  it("changes when the text changes", () => {
    expect(hashOutputRequestKey(base)).not.toBe(
      hashOutputRequestKey({ ...base, text: "A different summary." }),
    );
  });

  it("changes when the user changes, even with the same content", () => {
    expect(hashOutputRequestKey(base)).not.toBe(
      hashOutputRequestKey({ ...base, userId: "user_2" }),
    );
  });

  it("changes when sources change", () => {
    expect(hashOutputRequestKey(base)).not.toBe(
      hashOutputRequestKey({ ...base, sources: [] }),
    );
  });

  it("treats a missing clientId consistently", () => {
    const withoutClient = hashOutputRequestKey({
      ...base,
      clientId: undefined,
    });
    expect(withoutClient).toBe(
      hashOutputRequestKey({ ...base, clientId: undefined }),
    );
    expect(withoutClient).not.toBe(hashOutputRequestKey(base));
  });
});
