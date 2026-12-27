import { afterEach, describe, expect, it } from "vitest";
import { SafeError } from "@/utils/error";
import type { EmailProvider } from "@/utils/email/types";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import {
  IMAP_METHOD_SUPPORT,
  ImapUnsupportedError,
} from "@/utils/imap/provider";
import { createTestProvider, rawMessage } from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

async function setup(options: Parameters<typeof startFakeMailServer>[0] = {}) {
  server = await startFakeMailServer(options);
  const test = createTestProvider(server);
  closers.push(test.source);
  return { server, ...test, provider: test.provider as EmailProvider };
}

type MethodName = keyof typeof IMAP_METHOD_SUPPORT;
type SupportedMethod = {
  [K in MethodName]: (typeof IMAP_METHOD_SUPPORT)[K] extends "supported"
    ? K
    : never;
}[MethodName];
type UnsupportedMethod = Exclude<MethodName, SupportedMethod>;

describe("EmailProvider coverage", () => {
  it("answers 'not supported' for what IMAP cannot do, and the list matches the interface", async () => {
    const { provider } = await setup();
    const unsupported = (
      Object.keys(IMAP_METHOD_SUPPORT) as MethodName[]
    ).filter(
      (key): key is UnsupportedMethod =>
        IMAP_METHOD_SUPPORT[key] === "unsupported",
    );
    expect(unsupported.sort()).toEqual(
      [
        "blockUnsubscribedEmail",
        "createAutoArchiveFilter",
        "createFilter",
        "deleteFilter",
        "getContactPhotos",
        "getFiltersList",
        "getSnoozeFolderIds",
        "startDraftAttachmentUpload",
      ].sort(),
    );
    for (const key of unsupported) {
      const method = (
        provider as unknown as Record<string, (...a: unknown[]) => unknown>
      )[key];
      expect(typeof method, key).toBe("function");
      let error: unknown;
      try {
        await method.call(provider);
      } catch (caught) {
        error = caught;
      }
      expect(error, key).toBeInstanceOf(ImapUnsupportedError);
      expect(error, key).toBeInstanceOf(SafeError);
    }
  });

  it("runs every supported method against a server", async () => {
    const { server: s, provider } = await setup();
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "Hello",
        messageId: "<h@x>",
        from: "Ann <ann@example.test>",
      }),
    );
    s.addMessage(
      "INBOX",
      rawMessage({
        subject: "Second",
        messageId: "<s@x>",
        inReplyTo: "<h@x>",
        references: "<h@x>",
      }),
    );
    s.addMessage(
      "Sent",
      rawMessage({
        subject: "Mine",
        messageId: "<m@x>",
        from: "person@example.test",
        to: "ann@example.test",
      }),
    );
    s.addMessage(
      "INBOX",
      rawMessage({ subject: "Untouched", messageId: "<k@x>" }),
    );
    const inbox = await provider.getInboxMessages(10);
    const first = inbox.find((m) => m.subject === "Hello");
    const keep = inbox.find((m) => m.subject === "Untouched");
    if (!(first && keep)) throw new Error("no message");
    const fresh = () =>
      provider.createDraft({
        to: "ann@example.test",
        subject: "Draft",
        messageHtml: "<p>hi</p>",
      });
    const threadId = first.threadId;
    const label = await provider.createLabel("Clients");
    const draft = await provider.createDraft({
      to: "ann@example.test",
      subject: "Draft",
      messageHtml: "<p>hi</p>",
    });
    const folderName = "Projects";

    const calls: Record<SupportedMethod, () => unknown> = {
      addDraftAttachment: () =>
        provider.addDraftAttachment(draft.id, {
          filename: "a.txt",
          mimeType: "text/plain",
          content: Buffer.from("x"),
        } as never),
      archiveMessage: () => provider.archiveMessage(first.id),
      archiveMessages: () => provider.archiveMessages([]),
      archiveThread: () =>
        provider.archiveThread(threadId, "person@example.test"),
      archiveThreadWithLabel: () =>
        provider.archiveThreadWithLabel(
          threadId,
          "person@example.test",
          label.id,
        ),
      bulkArchiveFromSenders: () =>
        provider.bulkArchiveFromSenders(
          ["nobody@example.test"],
          "person@example.test",
          "acct",
        ),
      bulkArchiveSenderOrThrow: () =>
        provider.bulkArchiveSenderOrThrow(
          "nobody@example.test",
          "person@example.test",
          "acct",
        ),
      bulkArchiveThreads: () =>
        provider.bulkArchiveThreads([], "person@example.test"),
      bulkTrashFromSenders: () =>
        provider.bulkTrashFromSenders(
          ["nobody@example.test"],
          "person@example.test",
          "acct",
        ),
      checkIfReplySent: () => provider.checkIfReplySent("ann@example.test"),
      countMessages: () => provider.countMessages({}),
      countReceivedMessages: () =>
        provider.countReceivedMessages("ann@example.test", 5),
      createDraft: () =>
        provider.createDraft({
          to: "a@example.test",
          subject: "s",
          messageHtml: "<p>x</p>",
        }),
      createLabel: () => provider.createLabel("Another"),
      deleteDraft: async () => provider.deleteDraft((await fresh()).id),
      deleteFolder: async () => {
        await provider.getOrCreateFolderIdByName("Temp");
        await provider.deleteFolder("Temp");
      },
      deleteLabel: () => provider.deleteLabel(label.id),
      draftEmail: () =>
        provider.draftEmail(
          first,
          { content: "Thanks" },
          "person@example.test",
        ),
      forwardEmail: () =>
        provider.forwardEmail(first, {
          to: "friend@example.test",
          content: "FYI",
        }),
      getAccessToken: () => provider.getAccessToken(),
      getAttachment: () =>
        provider.getAttachment(first.id, "1").catch(() => null),
      getAttachmentStream: () =>
        provider.getAttachmentStream(first.id, "1").catch(() => null),
      getDefaultLabelColor: () =>
        provider.getDefaultLabelColor("blue" as never),
      getDraft: () => provider.getDraft(draft.id),
      getDraftAttachments: () => provider.getDraftAttachments(draft.id),
      getDraftReferenceForMessage: () =>
        provider.getDraftReferenceForMessage(first.id),
      getDrafts: () => provider.getDrafts(),
      getFolderCounts: () => provider.getFolderCounts(),
      getFolders: () => provider.getFolders(),
      getForwardingAddresses: () => provider.getForwardingAddresses(),
      getInboxMessages: () => provider.getInboxMessages(),
      getInboxStats: () => provider.getInboxStats(),
      getLabelById: () => provider.getLabelById(label.id),
      getLabelByName: () => provider.getLabelByName("Clients"),
      getLabels: () => provider.getLabels(),
      getLabelsByIds: () => provider.getLabelsByIds?.([label.id]),
      getLatestMessageFromThreadSnapshot: () =>
        provider.getLatestMessageFromThreadSnapshot({
          id: threadId,
          messages: [first],
        }),
      getLatestMessageInThread: () =>
        provider.getLatestMessageInThread(threadId),
      getMailboxSyncPage: () => provider.getMailboxSyncPage({ limit: 10 }),
      getMessage: () => provider.getMessage(keep.id),
      getMessageByRfc822MessageId: () =>
        provider.getMessageByRfc822MessageId("<h@x>"),
      getMessageIdsInFolder: () =>
        provider.getMessageIdsInFolder({
          folder: "inbox",
          after: new Date(0),
          maxResults: 10,
        }),
      getMessageSource: () => provider.getMessageSource(keep.id),
      getMessagesBatch: () => provider.getMessagesBatch([keep.id]),
      getMessagesFromSender: () =>
        provider.getMessagesFromSender({ senderEmail: "ann@example.test" }),
      getMessagesWithAttachments: () => provider.getMessagesWithAttachments({}),
      getMessagesWithPagination: () => provider.getMessagesWithPagination({}),
      getOrCreateFolderIdByName: () =>
        provider.getOrCreateFolderIdByName(folderName),
      getOrCreateInboxZeroLabel: () =>
        provider.getOrCreateInboxZeroLabel("archived"),
      getOriginalMessage: () => provider.getOriginalMessage(first.id),
      getSendAsAddresses: () => provider.getSendAsAddresses(),
      getSentMessageIds: () => provider.getSentMessageIds({ maxResults: 5 }),
      getSentMessages: () => provider.getSentMessages(),
      getSentThreadsExcluding: () => provider.getSentThreadsExcluding({}),
      getSignatures: () => provider.getSignatures(),
      getThread: () => provider.getThread(threadId),
      getThreadMessages: () => provider.getThreadMessages(threadId),
      getThreadMessagesInInbox: () =>
        provider.getThreadMessagesInInbox(threadId),
      getThreads: () => provider.getThreads(),
      getThreadsFromSenderWithSubject: () =>
        provider.getThreadsFromSenderWithSubject("ann@example.test", 5),
      getThreadsWithLabel: () =>
        provider.getThreadsWithLabel({ labelId: label.id }),
      getThreadsWithParticipant: () =>
        provider.getThreadsWithParticipant({
          participantEmail: "ann@example.test",
        }),
      getThreadsWithQuery: () =>
        provider.getThreadsWithQuery({ query: { q: "Hello" } as never }),
      hasPreviousCommunicationsWithSenderOrDomain: () =>
        provider.hasPreviousCommunicationsWithSenderOrDomain({
          from: "ann@example.test",
          date: new Date(),
          messageId: "x",
        }),
      isReplyInThread: () => provider.isReplyInThread(first),
      isSentMessage: () => provider.isSentMessage(first),
      labelMessage: () =>
        provider.labelMessage({
          messageId: first.id,
          labelId: label.id,
          labelName: "Clients",
        }),
      localMailSyncStrategy: () => provider.localMailSyncStrategy,
      markMessagesReadState: () =>
        provider.markMessagesReadState([first.id], true),
      markMessagesStarredState: () =>
        provider.markMessagesStarredState([first.id], true),
      markNotSpam: () => provider.markNotSpam(threadId),
      markRead: () => provider.markRead(threadId),
      markReadThread: () => provider.markReadThread(threadId, false),
      markSpam: () => provider.markSpam(threadId),
      moveThreadToFolder: () =>
        provider.moveThreadToFolder(
          threadId,
          "person@example.test",
          folderName,
        ),
      name: () => provider.name,
      removeDraftAttachment: () =>
        provider.removeDraftAttachment(draft.id, "nothing"),
      removeThreadLabel: () => provider.removeThreadLabel(threadId, label.id),
      removeThreadLabels: () =>
        provider.removeThreadLabels(threadId, [label.id]),
      renameFolder: () => provider.renameFolder(folderName, "Projects2"),
      replyToEmail: () => provider.replyToEmail(first, "Thanks!"),
      searchContacts: () => provider.searchContacts("ann"),
      searchMessages: () => provider.searchMessages({ query: "Hello" }),
      searchThreads: () => provider.searchThreads({ query: "Hello" }),
      sendDraft: async () => provider.sendDraft((await fresh()).id),
      sendEmail: () =>
        provider.sendEmail({
          to: "ann@example.test",
          subject: "Hi",
          messageText: "Hello",
        }),
      sendEmailWithHtml: () =>
        provider.sendEmailWithHtml({
          to: "ann@example.test",
          subject: "Hi",
          messageHtml: "<p>Hello</p>",
        }),
      starMessage: () => provider.starMessage(first.id),
      syncLocalMail: () =>
        provider.syncLocalMail({ phase: "capabilities" } as never, {
          emailAccountId: "acct",
        }),
      toJSON: () => provider.toJSON(),
      trashMessages: () => provider.trashMessages([]),
      trashThread: () =>
        provider.trashThread(threadId, "person@example.test", "user"),
      unarchiveMessages: () => provider.unarchiveMessages([]),
      unarchiveThread: () => provider.unarchiveThread(threadId),
      untrashMessages: () => provider.untrashMessages([]),
      untrashThread: () => provider.untrashThread(threadId),
      unwatchEmails: () => provider.unwatchEmails(),
      updateDraft: async () =>
        provider.updateDraft((await fresh()).id, { subject: "Changed" }),
      updateLabel: () => provider.updateLabel(label.id, { name: "Clients2" }),
      watchEmails: () => provider.watchEmails(),
    };

    // Every key of the interface is in the table.
    const interfaceKeys: Array<keyof EmailProvider> = Object.keys(
      IMAP_METHOD_SUPPORT,
    ) as never;
    expect(Object.keys(calls).length + 8).toBe(interfaceKeys.length);

    const failures: string[] = [];
    for (const [name, call] of Object.entries(calls)) {
      try {
        await call();
      } catch (error) {
        if (error instanceof ImapUnsupportedError)
          failures.push(`${name}: answered not supported`);
        else failures.push(`${name}: ${(error as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
