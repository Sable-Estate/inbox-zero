import { describe, expect, it } from "vitest";
import {
  applyMetadataChange,
  deriveEffectiveMessage,
  type ConfirmedMessage,
} from "./effective-state";

const confirmed: ConfirmedMessage = {
  accountId: "a1",
  messageId: "m1",
  conversationId: "c1",
  subject: "Hello",
  preview: "World",
  from: "ada@example.com",
  to: ["me@example.com"],
  cc: [],
  receivedAtMs: 1,
  read: false,
  starred: false,
  folderId: "inbox",
  labelIds: ["INBOX"],
  categoryIds: [],
  roles: ["inbox"],
  hasAttachments: false,
  version: "1",
  deleted: false,
};

describe("applyMetadataChange", () => {
  it("removes inbox on archive and restores it on unarchive", () => {
    const archived = applyMetadataChange(confirmed, { kind: "archive" });
    expect(archived.roles).toEqual([]);
    const restored = applyMetadataChange(archived, { kind: "unarchive" });
    expect(restored.roles).toEqual(["inbox"]);
  });

  it("puts a trashed message back in the inbox unless only the Trash label is lifted", () => {
    const trashed = applyMetadataChange(confirmed, { kind: "trash" });
    expect(
      applyMetadataChange(trashed, { kind: "restore_from_trash" }).roles,
    ).toEqual(["inbox"]);
    expect(
      applyMetadataChange(trashed, {
        kind: "restore_from_trash",
        toInbox: false,
      }).roles,
    ).toEqual([]);
  });

  it("never puts a sent mail or a draft back in the inbox", () => {
    for (const own of ["sent", "draft"] as const) {
      const ownMail = { ...confirmed, roles: [own, "trash" as const] };
      expect(
        applyMetadataChange(ownMail, { kind: "restore_from_trash" }).roles,
      ).toEqual([own]);
    }
  });

  it("shows a sent mail or draft outside the inbox while Delete and its Undo are both pending", () => {
    for (const own of ["sent", "draft"] as const) {
      const ownMail = {
        ...confirmed,
        roles: [own],
        accountId: "a",
        messageId: "m",
        conversationId: "c",
        version: null,
        deleted: false,
      };
      const targets = [{ accountId: "a", messageId: "m" }];
      for (const undo of [
        { kind: "restore_from_trash" },
        { kind: "restore_from_trash", toInbox: false },
      ] as const) {
        const shown = deriveEffectiveMessage(ownMail, [
          { operationId: "1", change: { kind: "trash" }, targets },
          { operationId: "2", change: undo, targets },
        ]);
        expect(shown.roles).toEqual([own]);
      }
    }
  });

  it("puts a restored mail back in the folder it is sent to", () => {
    const trashed = applyMetadataChange(confirmed, { kind: "trash" });
    const restored = applyMetadataChange(trashed, {
      kind: "restore_from_trash",
      folderId: "folder-a",
    });
    expect(restored.roles).toEqual([]);
    expect(restored.folderId).toBe("folder-a");
  });

  it("applies read, star, trash, and spam changes", () => {
    expect(
      applyMetadataChange(confirmed, { kind: "set_read", read: true }).read,
    ).toBe(true);
    expect(
      applyMetadataChange(confirmed, { kind: "set_starred", starred: true })
        .starred,
    ).toBe(true);
    expect(applyMetadataChange(confirmed, { kind: "trash" }).roles).toEqual([
      "trash",
    ]);
    expect(
      applyMetadataChange(confirmed, { kind: "set_spam", spam: true }).roles,
    ).toEqual(["spam"]);
    expect(
      applyMetadataChange(confirmed, { kind: "snooze", untilMs: 1 }).roles,
    ).toEqual([]);
  });
});

describe("deriveEffectiveMessage", () => {
  it("applies pending archive without mutating confirmed facts used as input", () => {
    const effective = deriveEffectiveMessage(confirmed, [
      {
        operationId: "op1",
        change: { kind: "archive" },
        targets: [{ accountId: "a1", messageId: "m1" }],
      },
    ]);
    expect(effective.roles).toEqual([]);
    expect(effective.pendingOperationIds).toEqual(["op1"]);
    expect(confirmed.roles).toEqual(["inbox"]);
  });

  it("hides a draft while its discard is pending", () => {
    const effective = deriveEffectiveMessage(
      { ...confirmed, roles: ["draft"] },
      [
        {
          operationId: "op1",
          change: { kind: "discard_draft" },
          targets: [{ accountId: "a1", messageId: "m1" }],
        },
      ],
    );
    expect(effective.deleted).toBe(true);
  });

  it("keeps showing a pending discard's message once sync sees it sent", () => {
    const effective = deriveEffectiveMessage(
      { ...confirmed, roles: ["sent"] },
      [
        {
          operationId: "op1",
          change: { kind: "discard_draft" },
          targets: [{ accountId: "a1", messageId: "m1" }],
        },
      ],
    );
    expect(effective.deleted).toBe(false);
  });

  it("ignores pending effects after the message is deleted", () => {
    const effective = deriveEffectiveMessage({ ...confirmed, deleted: true }, [
      {
        operationId: "op1",
        change: { kind: "unarchive" },
        targets: [{ accountId: "a1", messageId: "m1" }],
      },
    ]);
    expect(effective.pendingOperationIds).toEqual([]);
  });
});
