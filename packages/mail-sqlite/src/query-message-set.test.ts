import { describe, expect, it } from "vitest";
import { createNodeSqliteDriver } from "./node-sqlite";
import { createSqliteMailStore } from "./store";

describe("a conversation with any of a list of messages", () => {
  it("matches through a message that is not in the folder shown, and skips the rest", async () => {
    const driver = createNodeSqliteDriver();
    const store = await createSqliteMailStore(driver, {
      runtime: {
        randomId: () => "id",
        async sha256(bytes) {
          const { createHash } = await import("node:crypto");
          return new Uint8Array(createHash("sha256").update(bytes).digest());
        },
      },
    });
    try {
      await store.ensureAccount({
        accountId: "acc",
        provider: "google",
        generation: "g1",
      });
      // c1: an archived tagged email and an untagged reply in the inbox.
      // c2: untagged, in the inbox. c3: tagged, but archived entirely.
      const rows: [string, string, number, string][] = [
        ["m1-old", "c1", 1, "archive"],
        ["m1-new", "c1", 2, "inbox"],
        ["m2", "c2", 3, "inbox"],
        ["m3", "c3", 4, "archive"],
      ];
      for (const [id, conversation, at, role] of rows) {
        await driver.write((tx) =>
          tx.execute(
            `INSERT INTO effective_messages(account_id,message_id,conversation_id,subject,preview,from_address,to_json,received_at_ms,read,starred,folder_id,label_ids_json,category_ids_json,roles_json,in_inbox,in_sent,in_draft,in_trash,in_spam,has_attachments,pending_operation_ids_json)
             VALUES ('acc',?,?,'Subject','Preview','a@example.com','[]',?,0,0,?, '[]','[]',?,?,0,0,0,0,0,'[]')`,
            [
              id,
              conversation,
              at,
              role,
              JSON.stringify([role]),
              role === "inbox" ? 1 : 0,
            ],
          ),
        );
      }
      const tagged = (ids: string[]) =>
        ({
          kind: "not",
          predicate: {
            kind: "no_matching_message",
            predicate: { kind: "message", ids },
          },
        }) as const;
      const list = async (ids: string[], inbox = true) => {
        const result = await store.readMailboxView({
          accountIds: ["acc"],
          predicate: {
            kind: "all",
            predicates: [
              ...(inbox
                ? [{ kind: "role" as const, role: "inbox" as const }]
                : []),
              tagged(ids),
            ],
          },
          order: "newest_first",
          pageSize: 25,
          after: null,
        });
        return result.view.conversations.map((c) => c.key.conversationId);
      };
      // c1 shows although only its untagged reply is in the inbox.
      expect(await list(["m1-old", "m3"])).toEqual(["c1"]);
      // a tag nobody has matches nothing
      expect(await list(["nobody"])).toEqual([]);
      expect(await list(["m2"])).toEqual(["c2"]);

      // Archive and All mail are decided on the whole conversation, also with a
      // tag beside them: c1 still has a message in the inbox, so it is not
      // archived; c3 is.
      const inFolder = async (mailbox: "archive" | "all", ids: string[]) => {
        const result = await store.readMailboxView({
          accountIds: ["acc"],
          predicate: {
            kind: "all",
            predicates: [{ kind: "mailbox", mailbox }, tagged(ids)],
          },
          order: "newest_first",
          pageSize: 25,
          after: null,
        });
        return {
          list: result.view.conversations.map((c) => c.key.conversationId),
          count: result.view.counts.matchingConversations,
        };
      };
      expect(await inFolder("archive", ["m1-old", "m3"])).toEqual({
        list: ["c3"],
        count: 1,
      });
      expect(await inFolder("all", ["m1-old", "m3"])).toEqual({
        list: ["c3", "c1"],
        count: 2,
      });
    } finally {
      await store.close();
    }
  });
});
