import { describe, expect, it, vi } from "vitest";
import type { gmail_v1 } from "@googleapis/gmail";
import { untrashThread } from "@/utils/gmail/trash";
import { GmailLabel } from "@/utils/gmail/label";

vi.mock("server-only", () => ({}));

describe("untrashThread", () => {
  it("puts the conversation back in the inbox besides its earlier labels", async () => {
    const untrash = vi.fn().mockResolvedValue({ data: {} });
    const modify = vi.fn().mockResolvedValue({ data: {} });
    const gmail = {
      users: { threads: { untrash, modify } },
    } as unknown as gmail_v1.Gmail;

    await untrashThread({ gmail, threadId: "t1" });

    expect(untrash).toHaveBeenCalledWith({ userId: "me", id: "t1" });
    expect(modify).toHaveBeenCalledWith({
      userId: "me",
      id: "t1",
      requestBody: { addLabelIds: [GmailLabel.INBOX] },
    });
  });
});
