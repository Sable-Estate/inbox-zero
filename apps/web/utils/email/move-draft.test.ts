import { describe, expect, it, vi } from "vitest";
import { copyDraftToMailbox, moveDraftToMailbox } from "./move-draft";

const content = {
  to: "ann@example.com",
  subject: "Re: Plan",
  messageHtml: "<p>Hi</p>",
};
const file = (name: string) => ({
  id: name,
  filename: name,
  mimeType: "text/plain",
  size: 3,
  disposition: "attachment" as const,
  messageId: "m1",
  providerAttachmentId: `pa-${name}`,
});

function setup({
  files = [] as string[],
  unreadable = [] as string[],
  createFails = false,
  addFails = [] as string[],
  sourceDeleteFails = false,
  sourceDeleteReturns = true,
} = {}) {
  const log: string[] = [];
  const source = {
    getDraftAttachments: vi.fn(async () => ({
      messageId: "m1",
      attachments: files.map(file),
    })),
    getAttachment: vi.fn(async (_m: string, id: string) => {
      log.push(`read ${id}`);
      if (unreadable.some((name) => id === `pa-${name}`))
        throw new Error("unreadable");
      return { data: Buffer.from("abc").toString("base64"), size: 3 };
    }),
    deleteDraft: vi.fn(async () => {
      log.push("delete source");
      if (sourceDeleteFails) throw new Error("delete failed");
      return sourceDeleteReturns;
    }),
  };
  const target = {
    createDraft: vi.fn(async () => {
      log.push("create target");
      if (createFails) throw new Error("save failed");
      return { id: "new-draft" };
    }),
    deleteDraft: vi.fn(async (id: string) => {
      log.push(`delete target ${id}`);
      return true;
    }),
    addDraftAttachment: vi.fn(async (_d: string, a: { filename: string }) => {
      log.push(`put ${a.filename}`);
      if (addFails.includes(a.filename)) throw new Error("put failed");
      return { messageId: "x", attachments: [], attachmentId: "a" };
    }),
  };
  return { source, target, log };
}

describe("moveDraftToMailbox", () => {
  it("deletes the first draft only after the new one holds everything", async () => {
    const { source, target, log } = setup({ files: ["a.txt"] });
    const result = await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(log).toEqual([
      "read pa-a.txt",
      "create target",
      "put a.txt",
      "delete source",
    ]);
    expect(result).toMatchObject({
      targetDraftId: "new-draft",
      sourceDraftDeleted: true,
      failedAttachments: [],
    });
  });

  it("a stop after the read leaves the first draft and writes nothing", async () => {
    const { source, target } = setup({ files: ["a.txt"], createFails: true });
    await expect(
      moveDraftToMailbox({
        source: source as never,
        target: target as never,
        draftId: "d1",
        content,
      }),
    ).rejects.toThrow("save failed");
    expect(source.deleteDraft).not.toHaveBeenCalled();
    expect(target.addDraftAttachment).not.toHaveBeenCalled();
  });

  it("a file list that cannot be read fails the move and touches neither draft", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    source.getDraftAttachments.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      moveDraftToMailbox({
        source: source as never,
        target: target as never,
        draftId: "d1",
        content,
      }),
    ).rejects.toThrow("unavailable");
    expect(target.createDraft).not.toHaveBeenCalled();
    expect(source.deleteDraft).not.toHaveBeenCalled();
  });

  it("a file that fails to arrive removes the new draft and leaves one draft", async () => {
    const { source, target, log } = setup({
      files: ["a.txt", "b.txt"],
      addFails: ["b.txt"],
    });
    const result = await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(result).toEqual({
      targetDraftId: null,
      failedAttachments: ["b.txt"],
      sourceDraftDeleted: false,
    });
    expect(log).toContain("delete target new-draft");
    expect(source.deleteDraft).not.toHaveBeenCalled();
  });

  it("moves two files whole to the other mailbox", async () => {
    const { source, target } = setup({ files: ["a.txt", "b.txt"] });
    const result = await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(target.addDraftAttachment).toHaveBeenCalledTimes(2);
    expect(result.targetDraftId).toBe("new-draft");
    expect(source.deleteDraft).toHaveBeenCalledWith("d1");
  });

  it("a stop after the new draft is created leaves both complete", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    target.addDraftAttachment.mockRejectedValueOnce(new Error("stop"));
    const result = await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(result.sourceDraftDeleted).toBe(false);
    expect(source.deleteDraft).not.toHaveBeenCalled();
  });

  it("names an attachment that cannot be read, creates nothing and keeps the first draft", async () => {
    const { source, target } = setup({
      files: ["a.txt", "b.txt"],
      unreadable: ["a.txt"],
    });
    const result = await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(result.failedAttachments).toEqual(["a.txt"]);
    expect(target.createDraft).not.toHaveBeenCalled();
    expect(result.sourceDraftDeleted).toBe(false);
  });

  it("keeps the conversation headers on the draft it creates", async () => {
    const { source, target } = setup();
    await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content: {
        ...content,
        replyHeaders: { headerMessageId: "<p@x>", references: "<a@x> <p@x>" },
      },
    });
    expect(target.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        replyHeaders: { headerMessageId: "<p@x>", references: "<a@x> <p@x>" },
      }),
    );
  });

  it("a source delete that throws still counts the move as done, with the new draft's id and sourceDraftDeleted false", async () => {
    const { source, target, log } = setup({
      files: ["a.txt"],
      sourceDeleteFails: true,
    });
    const result = await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(result).toEqual({
      targetDraftId: "new-draft",
      failedAttachments: [],
      sourceDraftDeleted: false,
    });
    expect(log).toContain("delete source");
  });

  it("sourceDraftDeleted follows what the provider's deleteDraft returns", async () => {
    const { source, target } = setup({
      files: ["a.txt"],
      sourceDeleteReturns: false,
    });
    const result = await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(result).toEqual({
      targetDraftId: "new-draft",
      failedAttachments: [],
      sourceDraftDeleted: false,
    });
  });

  it("never sends: the providers offer no send here", async () => {
    const { source, target } = setup();
    await moveDraftToMailbox({
      source: source as never,
      target: target as never,
      draftId: "d1",
      content,
    });
    expect(Object.keys(source)).not.toContain("sendDraft");
    expect(Object.keys(target)).not.toContain("sendDraft");
  });
});

describe("copying a draft for a send from another mailbox", () => {
  it("copies the draft and its files and leaves the source alone", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    const id = await copyDraftToMailbox({
      source,
      target,
      draftId: "d1",
      content,
    });
    expect(id).toBe("new-draft");
    expect(target.addDraftAttachment).toHaveBeenCalledTimes(1);
    expect(source.deleteDraft).not.toHaveBeenCalled();
  });

  it("refuses a draft that is gone instead of reading it as no files", async () => {
    const { source, target } = setup();
    source.getDraftAttachments.mockResolvedValue(null as never);
    await expect(
      copyDraftToMailbox({ source, target, draftId: "d1", content }),
    ).rejects.toThrow("Nothing was sent");
    expect(target.createDraft).not.toHaveBeenCalled();
  });

  it("refuses a file that cannot be read", async () => {
    const { source, target } = setup({
      files: ["a.txt"],
      unreadable: ["a.txt"],
    });
    await expect(
      copyDraftToMailbox({ source, target, draftId: "d1", content }),
    ).rejects.toThrow("a.txt");
    expect(target.createDraft).not.toHaveBeenCalled();
  });

  it("removes a partial copy when a file does not arrive", async () => {
    const { source, target } = setup({
      files: ["a.txt"],
      addFails: ["a.txt"],
    });
    await expect(
      copyDraftToMailbox({ source, target, draftId: "d1", content }),
    ).rejects.toMatchObject({ side: "target" });
    expect(target.deleteDraft).toHaveBeenCalledWith("new-draft");
  });
});

describe("what a copy counts and checks", () => {
  it("refuses a file that reads as empty although the draft says it has a size", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    source.getAttachment.mockResolvedValue({ data: "", size: 3 });
    await expect(
      copyDraftToMailbox({ source, target, draftId: "d1", content }),
    ).rejects.toThrow("a.txt");
    expect(target.createDraft).not.toHaveBeenCalled();
  });

  it("puts the file's real size on the copy, not the size the provider reported", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    source.getDraftAttachments.mockResolvedValue({
      messageId: "m1",
      attachments: [{ ...file("a.txt"), size: 4000 }],
    });
    await copyDraftToMailbox({ source, target, draftId: "d1", content });
    expect(target.addDraftAttachment.mock.calls[0][1]).toMatchObject({
      size: 3,
    });
  });

  it("limits the total by the bytes read, so overhead in a reported size cannot refuse it", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    source.getDraftAttachments.mockResolvedValue({
      messageId: "m1",
      attachments: [{ ...file("a.txt"), size: 18 * 1024 * 1024 + 500 }],
    });
    await expect(
      copyDraftToMailbox({ source, target, draftId: "d1", content }),
    ).resolves.toBe("new-draft");
  });

  it("refuses files that really total more than 18 MB, before creating anything", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    source.getAttachment.mockResolvedValue({
      data: Buffer.alloc(19 * 1024 * 1024).toString("base64"),
      size: 1,
    });
    await expect(
      copyDraftToMailbox({ source, target, draftId: "d1", content }),
    ).rejects.toThrow("18 MB");
    expect(target.createDraft).not.toHaveBeenCalled();
  });

  it("reports the copy's id and each file to the caller", async () => {
    const { source, target } = setup({ files: ["a.txt", "b.txt"] });
    const onCreated = vi.fn(async () => undefined);
    const onProgress = vi.fn(async () => undefined);
    await copyDraftToMailbox({
      source,
      target,
      draftId: "d1",
      content,
      onCreated,
      onProgress,
    });
    expect(onCreated).toHaveBeenCalledWith("new-draft");
    expect(onProgress).toHaveBeenCalledTimes(2);
  });
});

it("a move refuses a draft that is gone", async () => {
  const { source, target } = setup();
  source.getDraftAttachments.mockResolvedValue(null as never);
  await expect(
    moveDraftToMailbox({ source, target, draftId: "d1", content }),
  ).rejects.toThrow("Nothing was sent");
  expect(source.deleteDraft).not.toHaveBeenCalled();
});
