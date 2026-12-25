import { describe, expect, it } from "vitest";
import { getReaderRowIds, getScheduledMessageIds } from "./reader-row-ids";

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
  it("uses the open conversation's ids when sent from the same mailbox", () => {
    expect(getReaderRowIds({ ...base, fromOtherMailbox: false })).toEqual({
      threadId: "thread-a",
      messageIds: ["key-a"],
    });
  });

  it("undo after a change of sender touches no row of the first mailbox", () => {
    expect(getReaderRowIds({ ...base, fromOtherMailbox: true })).toEqual({
      threadId: "req-1",
      messageIds: [],
    });
  });
});

describe("getScheduledMessageIds", () => {
  it("send later after a change of sender carries no id of the first mailbox", () => {
    expect(
      getScheduledMessageIds({
        fromOtherMailbox: true,
        draftKeyMessageId: "key-a",
      }),
    ).toEqual([]);
    expect(
      getScheduledMessageIds({
        fromOtherMailbox: false,
        draftKeyMessageId: "key-a",
      }),
    ).toEqual(["key-a"]);
  });
});
