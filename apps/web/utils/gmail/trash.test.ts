import { describe, expect, it, vi } from "vitest";
import type { gmail_v1 } from "@googleapis/gmail";
import { untrashThread } from "@/utils/gmail/trash";
import { GmailLabel } from "@/utils/gmail/label";

vi.mock("server-only", () => ({}));

describe("untrashThread", () => {
  function createGmail(messages: Array<{ id: string; labelIds: string[] }>) {
    const untrash = vi.fn().mockResolvedValue({ data: {} });
    const get = vi.fn().mockResolvedValue({ data: { messages } });
    const batchModify = vi.fn().mockResolvedValue({ data: {} });
    const gmail = {
      users: { threads: { untrash, get }, messages: { batchModify } },
    } as unknown as gmail_v1.Gmail;
    return { gmail, untrash, batchModify };
  }

  it("puts the received mails of the conversation back in the inbox", async () => {
    const { gmail, untrash, batchModify } = createGmail([
      { id: "m1", labelIds: ["Label_1"] },
      { id: "m2", labelIds: [] },
    ]);

    await untrashThread({ gmail, threadId: "t1" });

    expect(untrash).toHaveBeenCalledWith({ userId: "me", id: "t1" });
    expect(batchModify).toHaveBeenCalledExactlyOnceWith({
      userId: "me",
      requestBody: { ids: ["m1", "m2"], addLabelIds: [GmailLabel.INBOX] },
    });
  });

  it("keeps a sent mail and a draft out of the inbox", async () => {
    const { gmail, batchModify } = createGmail([
      { id: "received", labelIds: [] },
      { id: "sent", labelIds: [GmailLabel.SENT] },
      { id: "draft", labelIds: [GmailLabel.DRAFT] },
    ]);

    await untrashThread({ gmail, threadId: "t1" });

    expect(batchModify).toHaveBeenCalledExactlyOnceWith({
      userId: "me",
      requestBody: { ids: ["received"], addLabelIds: [GmailLabel.INBOX] },
    });
  });

  it("changes nothing more when the conversation holds only own mails", async () => {
    const { gmail, batchModify } = createGmail([
      { id: "sent", labelIds: [GmailLabel.SENT] },
    ]);

    await untrashThread({ gmail, threadId: "t1" });

    expect(batchModify).not.toHaveBeenCalled();
  });
});
