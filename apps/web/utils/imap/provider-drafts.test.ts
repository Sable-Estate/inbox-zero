import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { createTestProvider, rawMessage } from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

async function setup() {
  server = await startFakeMailServer();
  const test = createTestProvider(server);
  closers.push(test.source);
  return test;
}

const file = {
  filename: "plan.txt",
  mimeType: "text/plain",
  content: Buffer.from("the plan"),
};

describe("editing a reply draft", () => {
  it("keeps the attachment and both reply headers", async () => {
    const { provider } = await setup();
    const draft = await provider.createDraft({
      to: "ann@example.test",
      subject: "Re: Plan",
      messageHtml: "<p>first</p>",
      replyHeaders: { headerMessageId: "<a@x>", references: "<z@x>" },
    });
    await provider.addDraftAttachment(draft.id, file);
    await provider.updateDraft(draft.id, { messageHtml: "<p>second</p>" });

    const after = await provider.getDraft(draft.id);
    expect(after?.attachments?.map((a) => a.filename)).toEqual(["plan.txt"]);
    expect(after?.headers["in-reply-to"]).toBe("<a@x>");
    expect(after?.headers.references).toBe("<z@x> <a@x>");
    expect(after?.textHtml).toContain("second");
  });

  it("keeps both headers when an attachment is added and removed", async () => {
    const { provider } = await setup();
    const draft = await provider.createDraft({
      to: "ann@example.test",
      subject: "Re: Plan",
      messageHtml: "<p>body</p>",
      replyHeaders: { headerMessageId: "<a@x>", references: "<z@x>" },
    });
    const added = await provider.addDraftAttachment(draft.id, file);
    const withFile = await provider.getDraft(draft.id);
    expect(withFile?.headers["in-reply-to"]).toBe("<a@x>");
    expect(withFile?.headers.references).toBe("<z@x> <a@x>");
    await provider.removeDraftAttachment(draft.id, added.attachmentId);
    const without = await provider.getDraft(draft.id);
    expect(without?.attachments ?? []).toEqual([]);
    expect(without?.headers["in-reply-to"]).toBe("<a@x>");
    expect(without?.headers.references).toBe("<z@x> <a@x>");
  });

  it("keeps the text of a draft that has no HTML part", async () => {
    const test = await setup();
    server?.addMessage(
      "Drafts",
      rawMessage({
        subject: "Plain",
        messageId: "<p@x>",
        body: "plain words",
      }),
      { flags: ["\\Draft"] },
    );
    const listed = await test.mailbox.listFolder("Drafts", {
      limit: 10,
      format: "metadata",
    });
    const reference = await test.provider.getDraftReferenceForMessage(
      listed.messages[0]?.id ?? "",
    );
    const draftId = reference?.id ?? "";
    await test.provider.updateDraft(draftId, { subject: "New subject" });
    const after = await test.provider.getDraft(draftId);
    expect(after?.headers.subject).toBe("New subject");
    expect(`${after?.textPlain ?? ""}${after?.textHtml ?? ""}`).toContain(
      "plain words",
    );
  });
});
