import { describe, expect, it, vi } from "vitest";

const tree = vi.hoisted(() => ({
  folders: [] as {
    id: string;
    parentFolderId: string;
    displayName: string;
    childFolderCount: number;
  }[],
}));
vi.mock("@/utils/redis", () => ({
  redis: { get: async () => null, set: async () => "OK" },
}));
vi.mock("@/utils/outlook/local-mail-sync", () => ({
  resolveOutlookLocalMailFolderIds: async () => ({
    inbox: "F-inbox",
    sentitems: "F-sent",
    drafts: "F-drafts",
    deleteditems: "F-deleted",
    junkemail: "F-junk",
  }),
  getOutlookMailFoldersPage: async ({
    parentFolderId,
  }: {
    parentFolderId?: string;
  }) => ({
    folders: tree.folders.filter((f) =>
      parentFolderId ? f.parentFolderId === parentFolderId : true,
    ),
    nextCursor: undefined,
  }),
}));

import type { OutlookClient } from "@/utils/outlook/client-types";
import { folderTree } from "@/utils/engine/mail/outlook-folders";
import {
  isAllowedMessagesLink,
  isItemNotFound,
} from "@/utils/engine/mail/outlook-graph";
import { outlookMark } from "@/utils/engine/mail/outlook-map";
import { createRunClock } from "@/utils/engine/run-clock";

describe("the next-page link Graph hands back", () => {
  it("is followed only on Graph's own host, https, no port, the messages path", () => {
    const good = "https://graph.microsoft.com/v1.0/me/messages?$skip=50";
    expect(isAllowedMessagesLink(good)).toBe(true);
    expect(
      isAllowedMessagesLink("https://evil.example/v1.0/me/messages?$skip=50"),
    ).toBe(false);
    expect(
      isAllowedMessagesLink(
        "https://graph.microsoft.com.evil.example/v1.0/me/messages",
      ),
    ).toBe(false);
    expect(
      isAllowedMessagesLink(
        "https://graph.microsoft.com:8443/v1.0/me/messages?$skip=50",
      ),
    ).toBe(false);
    expect(
      isAllowedMessagesLink("http://graph.microsoft.com/v1.0/me/messages"),
    ).toBe(false);
    expect(
      isAllowedMessagesLink("https://graph.microsoft.com/v1.0/me/mailFolders"),
    ).toBe(false);
    expect(
      isAllowedMessagesLink(
        "https://graph.microsoft.com/v1.0/users/x/messages",
      ),
    ).toBe(false);
    expect(isAllowedMessagesLink(undefined)).toBe(false);
    expect(isAllowedMessagesLink("not a url")).toBe(false);
  });
});

describe("a 404", () => {
  const notFound = (code: string) =>
    Object.assign(new Error("not found"), {
      statusCode: 404,
      code,
    });

  it("that names a message means the message is gone", () => {
    expect(isItemNotFound(notFound("ErrorItemNotFound"))).toBe(true);
    expect(isItemNotFound(notFound("ResourceNotFound"))).toBe(true);
  });

  it("that names the mailbox or the user does not delete anything", () => {
    for (const code of [
      "MailboxNotEnabledForRESTAPI",
      "MailboxNotFound",
      "ErrorNonExistentMailbox",
      "ErrorInvalidUser",
      "ErrorAccessDenied",
    ])
      expect(isItemNotFound(notFound(code))).toBe(false);
  });

  it("is not another status", () => {
    expect(
      isItemNotFound(
        Object.assign(new Error("x"), {
          statusCode: 500,
          code: "ErrorItemNotFound",
        }),
      ),
    ).toBe(false);
  });
});

describe("the mark of a message", () => {
  it("holds the change key and the folder, so a move or an edit changes it", () => {
    const base = { id: "m", changeKey: "ck1", parentFolderId: "F-inbox" };
    expect(outlookMark(base)).toBe(outlookMark({ ...base }));
    expect(outlookMark({ ...base, changeKey: "ck2" })).not.toBe(
      outlookMark(base),
    );
    expect(outlookMark({ ...base, parentFolderId: "F-other" })).not.toBe(
      outlookMark(base),
    );
    expect(outlookMark({ id: "m" })).toBe("|");
  });
});

describe("mail below Deleted Items and Junk Email", () => {
  const classify = (folderId: string) => {
    const clock = createRunClock(new Date("2026-12-25T10:00:00Z"), () => 0);
    return folderTree({
      client: {} as OutlookClient,
      emailAccountId: "made-up-account",
      clock,
    }).classify(folderId, "backfill");
  };
  const folder = (
    id: string,
    parentFolderId: string,
    childFolderCount = 0,
  ) => ({
    id,
    parentFolderId,
    displayName: id,
    childFolderCount,
  });

  it("is kept out, however deep; Inbox and its children are not", async () => {
    tree.folders = [
      folder("F-inbox", "F-root", 1),
      folder("F-sent", "F-root"),
      folder("F-drafts", "F-root"),
      folder("F-deleted", "F-root", 1),
      folder("F-junk", "F-root", 1),
      folder("F-in-child", "F-inbox"),
      folder("F-del-1", "F-deleted", 1),
      folder("F-del-2", "F-del-1"),
      folder("F-junk-1", "F-junk"),
    ];
    for (const id of [
      "F-deleted",
      "F-junk",
      "F-drafts",
      "F-del-1",
      "F-del-2",
      "F-junk-1",
    ])
      expect((await classify(id)).keptOut, id).toBe(true);
    expect((await classify("F-inbox")).keptOut).toBe(false);
    const child = await classify("F-in-child");
    expect(child.keptOut).toBe(false);
    expect(child.folder).toBe("inbox");
  });
});
