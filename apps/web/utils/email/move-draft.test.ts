import { describe, expect, it, vi } from "vitest";
import { copyDraftToMailbox } from "./move-draft";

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

  it("tells an expired sign-in as itself, not as an unreadable file", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    source.getAttachment.mockRejectedValue(new Error("invalid_grant"));
    await expect(
      copyDraftToMailbox({ source, target, draftId: "d1", content }),
    ).rejects.toMatchObject({
      side: "source",
      cause: expect.objectContaining({ message: "invalid_grant" }),
    });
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
    // Each file read, once before the copy is made, and each file put on it.
    expect(onProgress).toHaveBeenCalledTimes(5);
  });
});

describe("the lease is renewed while the copy is made", () => {
  it("renews after each file is read and again directly before the copy is created", async () => {
    const { source, target } = setup({ files: ["a.txt", "b.txt"] });
    const log: string[] = [];
    source.getAttachment.mockImplementation((async () => {
      log.push("read");
      return { data: Buffer.from("x").toString("base64") };
    }) as never);
    target.createDraft.mockImplementation((async () => {
      log.push("create");
      return { id: "new-draft" };
    }) as never);
    await copyDraftToMailbox({
      source,
      target,
      draftId: "d1",
      content,
      onProgress: async () => {
        log.push("renew");
      },
    });
    expect(log.slice(0, 6)).toEqual([
      "read",
      "renew",
      "read",
      "renew",
      "renew",
      "create",
    ]);
  });

  it("lets a lost lease through as itself, not as an unreadable file", async () => {
    const { source, target } = setup({ files: ["a.txt"] });
    const lost = new Error("lease lost");
    await expect(
      copyDraftToMailbox({
        source,
        target,
        draftId: "d1",
        content,
        onProgress: async () => {
          throw lost;
        },
      }),
    ).rejects.toMatchObject({ cause: lost });
    expect(target.createDraft).not.toHaveBeenCalled();
  });
});
