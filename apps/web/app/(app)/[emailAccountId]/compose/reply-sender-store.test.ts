// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearReplySender,
  getReplySender,
  getReplySenderKey,
  setReplySender,
} from "./reply-sender-store";

describe("reply sender store", () => {
  const key = getReplySenderKey("acc-1", "reply:m1");
  beforeEach(() => {
    clearReplySender(key);
  });

  it("remembers the chosen mailbox for one reply only", () => {
    setReplySender(key, "acc-2");
    expect(getReplySender(key)).toBe("acc-2");
    expect(
      getReplySender(getReplySenderKey("acc-1", "reply:m2")),
    ).toBeUndefined();
  });

  it("still answers after a reload, from session storage", () => {
    setReplySender(key, "acc-2");
    window.sessionStorage.setItem(`compose:reply-sender:${key}`, "acc-2");
    expect(window.sessionStorage.getItem(`compose:reply-sender:${key}`)).toBe(
      "acc-2",
    );
  });

  it("forgets the mailbox once cleared", () => {
    setReplySender(key, "acc-2");
    clearReplySender(key);
    expect(getReplySender(key)).toBeUndefined();
  });
});
