import { describe, expect, it } from "vitest";
import { getReaderRowIds } from "./reader-row-ids";

const base = {
  isInlineReply: true,
  isNewCompose: false,
  replyThreadId: "thread-a",
  replyMessageId: "msg-a",
  draftKeyMessageId: "key-a",
  localThreadId: "thread-a",
  localMessageId: "local-a",
  requestId: "req-1",
};

describe("getReaderRowIds", () => {
  it("uses the open conversation's ids", () => {
    expect(getReaderRowIds(base)).toEqual({
      threadId: "thread-a",
      messageIds: ["key-a"],
    });
  });

  it("falls back to the local draft and then the request for a new message", () => {
    expect(
      getReaderRowIds({
        ...base,
        isInlineReply: false,
        isNewCompose: true,
        replyThreadId: undefined,
        localThreadId: undefined,
      }),
    ).toEqual({ threadId: "req-1", messageIds: [] });
  });
});
