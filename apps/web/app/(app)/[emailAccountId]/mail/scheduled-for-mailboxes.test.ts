import { describe, expect, it } from "vitest";
import { loadScheduledForMailboxes } from "./scheduled-for-mailboxes";

const row = (id: string, sendAt: string) => ({ id, sendAt, status: "PENDING" });

describe("loadScheduledForMailboxes", () => {
  it("joins the mailboxes by send time and names the one that failed", async () => {
    const result = await loadScheduledForMailboxes(
      ["a", "b", "c"],
      async ([, accountId]: unknown[] | readonly unknown[]) => {
        if (accountId === "c") throw new Error("down");
        return {
          scheduledEmails:
            accountId === "a"
              ? [row("a1", "2026-12-27T10:00:00Z")]
              : [row("b1", "2026-12-26T10:00:00Z")],
        };
      },
    );
    expect(result.rows.map((r) => [r.accountId, r.row.id])).toEqual([
      ["b", "b1"],
      ["a", "a1"],
    ]);
    expect(result.failedAccountIds).toEqual(["c"]);
  });
});
