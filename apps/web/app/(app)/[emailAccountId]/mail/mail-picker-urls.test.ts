import { describe, expect, it } from "vitest";
import {
  getAllMailboxesUrl,
  getFolderUrl,
  getSingleMailboxUrl,
} from "./mail-picker-urls";

describe("mail picker addresses", () => {
  it("keeps the folder when moving between one mailbox and all", () => {
    expect(getAllMailboxesUrl("a1", "type=sent")).toBe(
      "/a1/mail?accountScope=all&type=sent",
    );
    expect(getSingleMailboxUrl("a2", "accountScope=all&type=sent")).toBe(
      "/a2/mail?type=sent",
    );
  });

  it("drops a label or folder of one mailbox when changing mailbox", () => {
    expect(getSingleMailboxUrl("a2", "labelId=Label_1&type=inbox")).toBe(
      "/a2/mail",
    );
    expect(getAllMailboxesUrl("a1", "folderId=f1")).toBe(
      "/a1/mail?accountScope=all",
    );
  });

  it("changes folder in All inboxes without leaving it", () => {
    expect(getFolderUrl("a1", "accountScope=all", "snoozed")).toBe(
      "/a1/mail?accountScope=all&type=snoozed",
    );
    expect(getFolderUrl("a1", "accountScope=all&type=sent", "inbox")).toBe(
      "/a1/mail?accountScope=all",
    );
    expect(getFolderUrl("a1", "labelId=x&thread-id=t", "draft")).toBe(
      "/a1/mail?type=draft",
    );
  });
});
