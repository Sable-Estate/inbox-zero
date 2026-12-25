import { describe, expect, it } from "vitest";
import { getReplyToEmailPayload } from "./reply-to-email-payload";

describe("getReplyToEmailPayload", () => {
  it("keeps the thread id when forwarding, so the forward stays in its thread", () => {
    expect(
      getReplyToEmailPayload({
        threadId: "thread-1",
        headerMessageId: undefined,
        references: "",
        forwardedMessageId: "message-1",
      }),
    ).toEqual({ threadId: "thread-1", forwardedMessageId: "message-1" });
  });

  it("sends the full threading metadata of a reply", () => {
    expect(
      getReplyToEmailPayload({
        threadId: "thread-1",
        headerMessageId: "<message-1@example.com>",
        references: "<root@example.com>",
        messageId: "message-1",
      }),
    ).toEqual({
      threadId: "thread-1",
      headerMessageId: "<message-1@example.com>",
      references: "<root@example.com>",
      messageId: "message-1",
    });
  });

  it.each([
    ["a new email", undefined],
    ["an email with no thread", { threadId: undefined }],
    ["a blank thread id", { threadId: "  " }],
  ])("sends no threading metadata for %s", (_description, replyingToEmail) => {
    expect(getReplyToEmailPayload(replyingToEmail)).toBeUndefined();
  });
});

describe("getReplyToEmailPayload from another mailbox", () => {
  it("keeps the headers and drops every id of the first mailbox", () => {
    expect(
      getReplyToEmailPayload(
        {
          threadId: "thread-1",
          headerMessageId: " <message-1@example.com> ",
          references: "<root@example.com>",
          messageId: "message-1",
          forwardedMessageId: "message-2",
        },
        { fromOtherMailbox: true },
      ),
    ).toEqual({
      headerMessageId: "<message-1@example.com>",
      references: "<root@example.com>",
    });
  });

  it("sends nothing for a forward, which has no headers to keep", () => {
    expect(
      getReplyToEmailPayload(
        { threadId: "thread-1", forwardedMessageId: "m" },
        { fromOtherMailbox: true },
      ),
    ).toBeUndefined();
  });

  it("is byte for byte the payload of today without a change", () => {
    const input = {
      threadId: "t",
      headerMessageId: "<a@b>",
      references: "<r@b>",
      messageId: "m",
    };
    expect(getReplyToEmailPayload(input)).toEqual(
      getReplyToEmailPayload(input, { fromOtherMailbox: false }),
    );
  });
});

it("keeps a payload that was already stripped for another mailbox", () => {
  const stripped = { headerMessageId: "<a@b>", references: "<r@b>" };
  expect(getReplyToEmailPayload(stripped)).toEqual(stripped);
});
