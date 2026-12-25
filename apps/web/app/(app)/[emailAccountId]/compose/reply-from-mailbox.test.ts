import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canReplyFromOtherMailbox,
  getReplyFromAccounts,
  getRecipientsAfterSenderChange,
  replyFromOtherMailbox,
} from "./reply-from-mailbox";

const base = {
  recipients: { to: "ann@example.com", cc: "bob@example.com", bcc: "" },
  previousSender: "work@example.com",
  newSender: "home@example.org",
  originalRecipients: "work@example.com, bob@example.com",
};

describe("getRecipientsAfterSenderChange", () => {
  it("keeps the first mailbox in Cc on reply all when it was a recipient", () => {
    expect(getRecipientsAfterSenderChange({ ...base, replyAll: true })).toEqual(
      {
        to: "ann@example.com",
        cc: "bob@example.com, work@example.com",
        bcc: "",
      },
    );
  });

  it("does not add the first mailbox to a plain reply", () => {
    expect(
      getRecipientsAfterSenderChange({ ...base, replyAll: false }).cc,
    ).toBe("bob@example.com");
  });

  it("does not add it when the original was not sent to it", () => {
    expect(
      getRecipientsAfterSenderChange({
        ...base,
        replyAll: true,
        originalRecipients: "bob@example.com",
      }).cc,
    ).toBe("bob@example.com");
  });

  it("removes the new sender from every field", () => {
    const result = getRecipientsAfterSenderChange({
      ...base,
      recipients: {
        to: "ann@example.com, Home <home@example.org>",
        cc: "HOME@example.org",
        bcc: "home@example.org",
      },
      replyAll: false,
    });
    expect(result).toEqual({ to: "ann@example.com", cc: "", bcc: "" });
  });

  it("changing the sender twice and back restores the first recipients", () => {
    const toOther = getRecipientsAfterSenderChange({ ...base, replyAll: true });
    const third = getRecipientsAfterSenderChange({
      recipients: toOther,
      previousSender: "home@example.org",
      newSender: "third@example.net",
      originalRecipients: base.originalRecipients,
      replyAll: true,
    });
    const back = getRecipientsAfterSenderChange({
      recipients: third,
      previousSender: "third@example.net",
      newSender: "work@example.com",
      originalRecipients: base.originalRecipients,
      replyAll: true,
    });
    expect(back).toEqual({
      to: "ann@example.com",
      cc: "bob@example.com",
      bcc: "",
    });
  });
});

afterEach(() => {
  replyFromOtherMailbox.enabled = false;
});

describe("with the switch off", () => {
  const accounts = [{ id: "a" }, { id: "b" }];

  it("offers a reply only its own mailbox, a new message every one, a forward none", () => {
    expect(getReplyFromAccounts({}, accounts, "b")).toEqual([{ id: "b" }]);
    expect(getReplyFromAccounts(undefined, accounts, "b")).toEqual(accounts);
    expect(
      getReplyFromAccounts({ forwardedMessageId: "m" }, accounts, "a"),
    ).toBe(undefined);
    expect(canReplyFromOtherMailbox({})).toBe(false);
  });

  it("brings the other mailboxes back when the switch is on", () => {
    replyFromOtherMailbox.enabled = true;
    expect(getReplyFromAccounts({}, accounts, "b")).toEqual(accounts);
    expect(
      getReplyFromAccounts({ forwardedMessageId: "m" }, accounts, "a"),
    ).toBe(undefined);
  });
});

describe("canReplyFromOtherMailbox", () => {
  beforeEach(() => {
    replyFromOtherMailbox.enabled = true;
  });

  it("is false for a forward, whose files only the receiving mailbox can attach", () => {
    expect(canReplyFromOtherMailbox({ forwardedMessageId: "m1" })).toBe(false);
  });

  it("is true for a reply", () => {
    expect(canReplyFromOtherMailbox({})).toBe(true);
  });
});

describe("getReplyFromAccounts", () => {
  beforeEach(() => {
    replyFromOtherMailbox.enabled = true;
  });

  it("shows no picker to a person with one mailbox", () => {
    expect(
      getReplyFromAccounts({ messageId: "m1" } as never, [{ id: "a" }], "a"),
    ).toBe(undefined);
  });

  it("offers every mailbox for a reply when there are several", () => {
    expect(getReplyFromAccounts({}, [{ id: "a" }, { id: "b" }], "a")).toEqual([
      { id: "a" },
      { id: "b" },
    ]);
  });

  it("offers none for a forward", () => {
    expect(
      getReplyFromAccounts(
        { forwardedMessageId: "m" },
        [{ id: "a" }, { id: "b" }],
        "a",
      ),
    ).toBe(undefined);
  });
});
