import type { Attachment as MailAttachment } from "nodemailer/lib/mailer";
import type { Logger } from "@/utils/logger";
import type { ParsedMessage } from "@/utils/types";
import { SafeError } from "@/utils/error";
import { GmailLabel } from "@/utils/gmail/label";
import {
  getGmailDefaultLabelColor,
  inboxZeroLabels,
  type InboxZeroLabel,
  type LabelColorName,
} from "@/utils/label";
import type {
  BulkArchiveResult,
  BulkArchiveThread,
  DraftAttachmentsResult,
  EmailFolderCount,
  EmailLabel,
  EmailLabelColor,
  EmailLabelUpdate,
  EmailProvider,
  EmailSignature,
  EmailThread,
  FinishOutgoingHtml,
  OnSendAccepted,
  GetThreadOptions,
  MailboxSyncPage,
  MessageIdPage,
  SendEmailOptions,
  SentMessagePage,
} from "@/utils/email/types";
import type { OutlookFolder } from "@/utils/outlook/folders";
import type { SendEmailBody } from "@/utils/types/mail";
import { createReplyContent } from "@/utils/gmail/reply";
import {
  forwardEmailHtml,
  forwardEmailSubject,
  forwardEmailText,
} from "@/utils/gmail/forward";
import { buildReplyMessageText } from "@/utils/gmail/mail";
import { renderReplyBodyHtml } from "@/utils/email/reply-body-html";
import { formatReplySubject } from "@/utils/email/subject";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import {
  buildReplyAllRecipients,
  formatCcList,
  mergeAndDedupeRecipients,
} from "@/utils/email/reply-all";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { composeMail, withoutBccHeader } from "@/utils/imap/compose";
import type { ImapAccountSettings } from "@/utils/imap/connection";
import {
  errorCode,
  folderLogId,
  ImapReadRefusedError,
} from "@/utils/imap/errors";
import { decodeMessageId, ImapMessageNotFoundError } from "@/utils/imap/ids";
import {
  type FolderEntry,
  type ImapMailbox,
  labelKey,
} from "@/utils/imap/mailbox";
import type { ImapNetwork } from "@/utils/imap/network";
import {
  type MailCriteria,
  parseSearchText,
  toImapSearch,
} from "@/utils/imap/search";
import { submitMail } from "@/utils/imap/send";
import { redirectRawMessageToEmailTestSink } from "@/utils/email/test-sink";
import type { ImapStore } from "@/utils/imap/store";
import type { FolderRole } from "@/utils/imap/folders";
import { parseMessageSource } from "@/utils/imap/mime";
import { threadIdForRoot } from "@/utils/imap/threading";

export class ImapUnsupportedError extends SafeError {
  constructor(what: string) {
    super(`${what} is not supported for this mailbox`);
    this.name = "ImapUnsupportedError";
  }
}

type Support = "supported" | "unsupported";

/**
 * Every EmailProvider method is listed here, so adding one to the interface
 * fails to compile until it is decided. A test calls each "unsupported" one
 * and each "supported" one against a made-up server.
 */
export const IMAP_METHOD_SUPPORT = {
  addDraftAttachment: "supported",
  archiveMessage: "supported",
  archiveMessages: "supported",
  archiveThread: "supported",
  archiveThreadWithLabel: "supported",
  blockUnsubscribedEmail: "unsupported",
  bulkArchiveFromSenders: "supported",
  bulkArchiveSenderOrThrow: "supported",
  bulkArchiveThreads: "supported",
  bulkTrashFromSenders: "supported",
  checkIfReplySent: "supported",
  countMessages: "supported",
  countReceivedMessages: "supported",
  createAutoArchiveFilter: "unsupported",
  createDraft: "supported",
  createFilter: "unsupported",
  createLabel: "supported",
  deleteDraft: "supported",
  deleteFilter: "unsupported",
  deleteFolder: "supported",
  deleteLabel: "supported",
  draftEmail: "supported",
  forwardEmail: "supported",
  getAccessToken: "supported",
  getAttachment: "supported",
  getAttachmentStream: "supported",
  getContactPhotos: "unsupported",
  getDefaultLabelColor: "supported",
  getDraft: "supported",
  getDraftAttachments: "supported",
  getDraftReferenceForMessage: "supported",
  getDrafts: "supported",
  getFiltersList: "unsupported",
  getFolderCounts: "supported",
  getFolders: "supported",
  getForwardingAddresses: "supported",
  getInboxMessages: "supported",
  getInboxStats: "supported",
  getLabelById: "supported",
  getLabelByName: "supported",
  getLabels: "supported",
  getLabelsByIds: "supported",
  getLatestMessageFromThreadSnapshot: "supported",
  getLatestMessageInThread: "supported",
  getMailboxSyncPage: "supported",
  getMessage: "supported",
  getMessageByRfc822MessageId: "supported",
  getMessageIdsInFolder: "supported",
  getMessageSource: "supported",
  getMessagesBatch: "supported",
  getMessagesFromSender: "supported",
  getMessagesWithAttachments: "supported",
  getMessagesWithPagination: "supported",
  getOrCreateFolderIdByName: "supported",
  getOrCreateInboxZeroLabel: "supported",
  getOriginalMessage: "supported",
  getSendAsAddresses: "supported",
  getSentMessageIds: "supported",
  getSentMessages: "supported",
  getSentThreadsExcluding: "supported",
  getSignatures: "supported",
  getSnoozeFolderIds: "unsupported",
  getThread: "supported",
  getThreadMessages: "supported",
  getThreadMessagesInInbox: "supported",
  getThreads: "supported",
  getThreadsFromSenderWithSubject: "supported",
  getThreadsWithLabel: "supported",
  getThreadsWithParticipant: "supported",
  getThreadsWithQuery: "supported",
  hasPreviousCommunicationsWithSenderOrDomain: "supported",
  isReplyInThread: "supported",
  isSentMessage: "supported",
  labelMessage: "supported",
  localMailSyncStrategy: "supported",
  markMessagesReadState: "supported",
  markMessagesStarredState: "supported",
  markNotSpam: "supported",
  markRead: "supported",
  markReadThread: "supported",
  markSpam: "supported",
  moveThreadToFolder: "supported",
  name: "supported",
  removeDraftAttachment: "supported",
  removeThreadLabel: "supported",
  removeThreadLabels: "supported",
  renameFolder: "supported",
  replyToEmail: "supported",
  searchContacts: "supported",
  searchMessages: "supported",
  searchThreads: "supported",
  sendDraft: "supported",
  sendEmail: "supported",
  sendEmailWithHtml: "supported",
  starMessage: "supported",
  startDraftAttachmentUpload: "unsupported",
  syncLocalMail: "supported",
  toJSON: "supported",
  trashMessages: "supported",
  trashThread: "supported",
  unarchiveMessages: "supported",
  unarchiveThread: "supported",
  untrashMessages: "supported",
  untrashThread: "supported",
  unwatchEmails: "supported",
  updateDraft: "supported",
  updateLabel: "supported",
  watchEmails: "supported",
} as const satisfies Record<keyof EmailProvider, Support>;

const SYSTEM_LABELS: EmailLabel[] = [
  GmailLabel.INBOX,
  GmailLabel.SENT,
  GmailLabel.DRAFT,
  GmailLabel.TRASH,
  GmailLabel.SPAM,
  GmailLabel.STARRED,
  GmailLabel.UNREAD,
].map((id) => ({ id, name: id, type: "system" }));

const DRAFT_PREFIX = "imapdraft.";
const MAX_THREADS = 50;

export class ImapProvider implements EmailProvider {
  readonly name = "imap" as const;
  readonly localMailSyncStrategy = "folder-delta" as const;
  private readonly mailbox: ImapMailbox;
  private readonly store: ImapStore;
  private readonly settings: ImapAccountSettings;
  private readonly network?: ImapNetwork;
  private readonly logger: Logger;
  private readonly ownerEmail: string;
  private readonly timeZone?: string;

  constructor(deps: {
    mailbox: ImapMailbox;
    store: ImapStore;
    settings: ImapAccountSettings;
    network?: ImapNetwork;
    logger: Logger;
    ownerEmail: string;
    timeZone?: string;
  }) {
    this.mailbox = deps.mailbox;
    this.store = deps.store;
    this.settings = deps.settings;
    this.network = deps.network;
    this.logger = deps.logger;
    this.ownerEmail = deps.ownerEmail;
    this.timeZone = deps.timeZone;
  }

  toJSON() {
    return { name: this.name, type: "ImapProvider" };
  }

  getAccessToken(): string {
    // Nothing here is an access token: the password never leaves the provider.
    return "";
  }

  isReplyInThread(message: ParsedMessage): boolean {
    return Boolean(message.headers["in-reply-to"]);
  }

  isSentMessage(message: ParsedMessage): boolean {
    return message.labelIds?.includes(GmailLabel.SENT) || false;
  }

  getDefaultLabelColor(colorName: LabelColorName): EmailLabelColor {
    return getGmailDefaultLabelColor(colorName);
  }

  // --- reading messages --------------------------------------------------

  async getMessage(
    messageId: string,
    options?: { format?: "full" | "metadata" },
  ): Promise<ParsedMessage> {
    return this.mailbox.readMessage(messageId, options?.format ?? "full");
  }

  async getMessagesBatch(messageIds: string[]): Promise<ParsedMessage[]> {
    return this.mailbox.readMessages(messageIds, "full");
  }

  async getMessageSource(messageId: string): Promise<Buffer> {
    return this.mailbox.getSource(messageId);
  }

  async getMessageByRfc822MessageId(
    rfc822MessageId: string,
  ): Promise<ParsedMessage | null> {
    const rows = await this.store.getRowsByHeaderMessageId(rfc822MessageId);
    const row = rows[0];
    if (!row) return null;
    return this.mailbox.readMessage(row.messageId).catch(() => null);
  }

  async getOriginalMessage(
    originalMessageId: string | undefined,
  ): Promise<ParsedMessage | null> {
    if (!originalMessageId) return null;
    return this.mailbox.readMessage(originalMessageId).catch(() => null);
  }

  async getAttachment(messageId: string, attachmentId: string) {
    const stream = await this.getAttachmentStream(messageId, attachmentId);
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const data = Buffer.concat(chunks);
    return { data: data.toString("base64"), size: data.length };
  }

  getAttachmentStream(
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    return this.mailbox.streamPart(messageId, attachmentId, signal);
  }

  // --- lists and threads -------------------------------------------------

  async getInboxMessages(maxResults = 50): Promise<ParsedMessage[]> {
    return (await this.listRole("inbox", { limit: maxResults })).messages;
  }

  async getSentMessages(maxResults = 50): Promise<ParsedMessage[]> {
    return (await this.listRole("sent", { limit: maxResults })).messages;
  }

  async getDrafts(options?: { maxResults?: number }): Promise<ParsedMessage[]> {
    return (await this.listRole("drafts", { limit: options?.maxResults ?? 50 }))
      .messages;
  }

  async getInboxStats() {
    const inbox = await this.mailbox.roleFolder("inbox");
    return this.mailbox.folderCounts(inbox);
  }

  async getThread(
    threadId: string,
    options?: GetThreadOptions,
  ): Promise<EmailThread> {
    const messages = await this.threadMessages(
      threadId,
      options?.includeDrafts,
    );
    return toThread(threadId, messages);
  }

  async getThreadMessages(threadId: string): Promise<ParsedMessage[]> {
    return this.threadMessages(threadId, false);
  }

  async getThreadMessagesInInbox(threadId: string): Promise<ParsedMessage[]> {
    return (await this.threadMessages(threadId, false)).filter((m) =>
      m.labelIds?.includes(GmailLabel.INBOX),
    );
  }

  async getLatestMessageInThread(
    threadId: string,
  ): Promise<ParsedMessage | null> {
    return (await this.threadMessages(threadId, false)).at(-1) ?? null;
  }

  async getLatestMessageFromThreadSnapshot(
    thread: Pick<EmailThread, "id" | "messages">,
  ): Promise<ParsedMessage | null> {
    return thread.messages.at(-1) ?? null;
  }

  async getThreads(folderId?: string): Promise<EmailThread[]> {
    const folder = folderId ?? (await this.mailbox.roleFolder("inbox"));
    const page = await this.mailbox.listFolder(folder, { limit: MAX_THREADS });
    return groupIntoThreads(page.messages);
  }

  async getThreadsWithQuery(options: {
    query?: {
      type?: string;
      q?: string;
      labelId?: string;
      folderId?: string;
      fromEmail?: string;
      isUnread?: boolean;
    } & Record<string, unknown>;
    maxResults?: number;
    pageToken?: string;
  }): Promise<{ threads: EmailThread[]; nextPageToken?: string }> {
    const query = options.query ?? {};
    const criteria: MailCriteria = {};
    if (typeof query.q === "string")
      Object.assign(criteria, parseSearchText(query.q));
    if (typeof query.fromEmail === "string") criteria.from = query.fromEmail;
    if (query.isUnread) criteria.unread = true;
    const folderId =
      typeof query.folderId === "string"
        ? query.folderId
        : query.type === "sent"
          ? await this.mailbox.roleFolder("sent")
          : query.type === "archive"
            ? await this.mailbox.roleFolder("archive", { create: true })
            : await this.mailbox.roleFolder("inbox");
    const page = await this.mailbox.listFolder(folderId, {
      criteria: toImapSearch(criteria),
      limit: options.maxResults ?? MAX_THREADS,
      cursor: options.pageToken,
    });
    return {
      threads: groupIntoThreads(page.messages),
      nextPageToken: page.nextPageToken,
    };
  }

  async getThreadsWithLabel(options: {
    labelId: string;
    maxResults?: number;
  }): Promise<EmailThread[]> {
    const keys = await this.store.getMessageKeysWithLabel(options.labelId);
    const ids = [...(await this.idsForKeys(keys))].slice(
      0,
      options.maxResults ?? MAX_THREADS,
    );
    return groupIntoThreads(await this.mailbox.readMessages(ids, "metadata"));
  }

  async getThreadsWithParticipant(options: {
    participantEmail: string;
    maxThreads?: number;
  }): Promise<EmailThread[]> {
    const rows = await this.store.searchIndex({
      from: options.participantEmail,
      limit: options.maxThreads ?? 20,
    });
    const threads: EmailThread[] = [];
    for (const threadId of new Set(rows.map((r) => r.threadId))) {
      threads.push(await this.getThread(threadId));
    }
    return threads;
  }

  async getThreadsFromSenderWithSubject(sender: string, limit: number) {
    const rows = await this.store.searchIndex({ from: sender, limit });
    return rows.map((r) => ({
      id: r.threadId,
      snippet: "",
      subject: r.subject,
    }));
  }

  async getSentThreadsExcluding(options: {
    excludeToEmails?: string[];
    excludeFromEmails?: string[];
    maxResults?: number;
  }): Promise<EmailThread[]> {
    const sent = await this.getSentMessages(options.maxResults ?? 50);
    const excluded = (list?: string[]) =>
      (list ?? []).map((e) => e.toLowerCase());
    const excludeTo = excluded(options.excludeToEmails);
    const excludeFrom = excluded(options.excludeFromEmails);
    const kept = sent.filter(
      (m) =>
        !excludeTo.some((e) => m.headers.to.toLowerCase().includes(e)) &&
        !excludeFrom.some((e) => m.headers.from.toLowerCase().includes(e)),
    );
    return groupIntoThreads(kept);
  }

  async getMessagesWithPagination(options: {
    query?: string;
    maxResults?: number;
    pageToken?: string;
    folderId?: string;
    before?: Date;
    after?: Date;
    inboxOnly?: boolean;
    unreadOnly?: boolean;
  }) {
    const criteria: MailCriteria = {
      ...(options.query ? parseSearchText(options.query) : {}),
      after: options.after,
      before: options.before,
      unread: options.unreadOnly || undefined,
    };
    const folder =
      options.folderId ??
      (options.inboxOnly
        ? await this.mailbox.roleFolder("inbox")
        : await this.defaultListFolder());
    return this.mailbox.listFolder(folder, {
      criteria: toImapSearch(criteria),
      limit: options.maxResults ?? 50,
      cursor: options.pageToken,
    });
  }

  async getMessagesFromSender(options: {
    senderEmail: string;
    maxResults?: number;
    pageToken?: string;
    before?: Date;
    after?: Date;
  }) {
    return this.getMessagesWithPagination({
      query: `from:${options.senderEmail}`,
      maxResults: options.maxResults,
      pageToken: options.pageToken,
      before: options.before,
      after: options.after,
    });
  }

  async getMessagesWithAttachments(options: {
    maxResults?: number;
    pageToken?: string;
  }) {
    return this.getMessagesWithPagination({
      query: "has:attachment",
      maxResults: options.maxResults,
      pageToken: options.pageToken,
    });
  }

  async getMessageIdsInFolder(options: {
    folder: "inbox" | "sent";
    after: Date;
    maxResults: number;
    pageToken?: string;
  }): Promise<MessageIdPage> {
    const folder = await this.mailbox.roleFolder(options.folder);
    const page = await this.mailbox.listFolder(folder, {
      criteria: toImapSearch({ after: options.after }),
      limit: options.maxResults,
      cursor: options.pageToken,
      format: "metadata",
    });
    return {
      messages: page.messages.map((m) => ({ id: m.id, threadId: m.threadId })),
      nextPageToken: page.nextPageToken,
    };
  }

  async getSentMessageIds(options: {
    maxResults: number;
    after?: Date;
    before?: Date;
    pageToken?: string;
  }): Promise<SentMessagePage> {
    const folder = await this.mailbox.roleFolder("sent");
    const page = await this.mailbox.listFolder(folder, {
      criteria: toImapSearch({ after: options.after, before: options.before }),
      limit: options.maxResults,
      cursor: options.pageToken,
    });
    return {
      messages: page.messages.map((m) => ({ id: m.id, threadId: m.threadId })),
      nextPageToken: page.nextPageToken,
    };
  }

  async countMessages(options: {
    folderId?: string;
    labelId?: string;
  }): Promise<number> {
    if (options.labelId) {
      return (await this.store.getMessageKeysWithLabel(options.labelId)).length;
    }
    const folder = options.folderId ?? (await this.mailbox.roleFolder("inbox"));
    const { total } = await this.mailbox.folderCounts(folder);
    // A count asked for as a number has none to give: no 0 stands in.
    if (total === undefined) throw new ImapReadRefusedError();
    return total;
  }

  async countReceivedMessages(
    senderEmail: string,
    threshold: number,
  ): Promise<number> {
    const inbox = await this.mailbox.roleFolder("inbox");
    const uids = await this.mailbox.searchUids(
      inbox,
      toImapSearch({ from: senderEmail }),
    );
    return Math.min(uids.length, threshold);
  }

  async hasPreviousCommunicationsWithSenderOrDomain(options: {
    from: string;
    date: Date;
    messageId: string;
  }): Promise<boolean> {
    const address = extractEmailAddress(options.from);
    const domain = address.split("@")[1] ?? address;
    const rows = await this.store.searchIndex({
      from: domain,
      before: options.date,
      limit: 5,
    });
    return rows.some((r) => r.messageId !== options.messageId);
  }

  async checkIfReplySent(senderEmail: string): Promise<boolean> {
    const sent = await this.mailbox.maybeRoleFolder("sent");
    if (!sent) return false;
    return (
      (await this.mailbox.searchUids(sent, toImapSearch({ to: senderEmail })))
        .length > 0
    );
  }

  // --- searching ---------------------------------------------------------

  async searchMessages(options: {
    query: string;
    maxResults?: number;
    pageToken?: string;
    fromEmail?: string;
    readState?: "read" | "unread";
    folder?: "spam" | "trash";
    includeSpamTrash?: boolean;
    format?: "full" | "metadata";
  }): Promise<{
    messages: ParsedMessage[];
    nextPageToken?: string;
    notice?: "bodies_not_searched";
  }> {
    const criteria = parseSearchText(options.query);
    if (options.fromEmail) criteria.from = options.fromEmail;
    if (options.readState === "unread") criteria.unread = true;
    if (options.readState === "read") criteria.read = true;
    const folder = options.folder
      ? await this.mailbox.roleFolder(
          options.folder === "spam" ? "junk" : "trash",
        )
      : await this.defaultListFolder();
    try {
      const page = await this.mailbox.listFolder(folder, {
        criteria: toImapSearch(criteria),
        limit: options.maxResults ?? 50,
        cursor: options.pageToken,
        format: options.format,
      });
      // Some servers cannot search these words and answer with nothing.
      if (
        page.messages.length === 0 &&
        hasNonAscii(criteria) &&
        !options.pageToken
      ) {
        return this.searchStoredText(criteria, options.maxResults ?? 50);
      }
      return page;
    } catch (error) {
      // Only the server's search itself may fall back: the stored text has
      // no filters such as unread, so any other failure is an error.
      if (
        error instanceof ImapReadRefusedError &&
        hasNonAscii(criteria) &&
        !options.pageToken
      ) {
        return this.searchStoredText(criteria, options.maxResults ?? 50);
      }
      throw error;
    }
  }

  async searchThreads(options: {
    query: string;
    maxResults?: number;
    pageToken?: string;
    folder?: "spam" | "trash";
  }): Promise<{
    threads: EmailThread[];
    nextPageToken?: string;
    notice?: "bodies_not_searched";
  }> {
    const result = await this.searchMessages(options);
    return {
      threads: groupIntoThreads(result.messages),
      nextPageToken: result.nextPageToken,
      notice: result.notice,
    };
  }

  /**
   * The server cannot search these words, so the subjects and names we stored
   * while reading are searched instead. Bodies are not, and the answer says so.
   */
  private async searchStoredText(criteria: MailCriteria, limit: number) {
    const rows = await this.store.searchIndex({
      text: criteria.text ?? criteria.subject,
      from: criteria.from,
      after: criteria.after,
      before: criteria.before,
      limit,
    });
    const messages = await this.mailbox.readMessages(
      rows.map((r) => r.messageId),
      "metadata",
    );
    return {
      messages,
      notice: "bodies_not_searched" as const,
    };
  }

  // --- folders and labels ------------------------------------------------

  async getFolders(): Promise<OutlookFolder[]> {
    const folders = await this.mailbox.listFolders(true);
    return Promise.all(folders.map((folder) => this.toOutlookFolder(folder)));
  }

  async getFolderCounts(): Promise<EmailFolderCount[]> {
    const folders = await this.mailbox.listFolders();
    return Promise.all(
      folders.map(async (folder) => ({
        id: folder.path,
        name: folder.name,
        ...(await this.mailbox.folderCounts(folder.path)),
      })),
    );
  }

  async getOrCreateFolderIdByName(folderName: string): Promise<string> {
    const found = (await this.mailbox.listFolders()).find(
      (f) => f.path === folderName || f.name === folderName,
    );
    if (found) return found.path;
    await this.mailbox.createFolder(folderName);
    return folderName;
  }

  async renameFolder(folderId: string, name: string): Promise<void> {
    await this.mailbox.renameFolder(folderId, name);
  }

  async deleteFolder(folderId: string): Promise<void> {
    await this.mailbox.deleteFolder(folderId);
  }

  async getLabels(): Promise<EmailLabel[]> {
    const custom = await this.store.listLabels();
    return [...SYSTEM_LABELS, ...custom.map(toEmailLabel)];
  }

  async getLabelsByIds(labelIds: string[]): Promise<Map<string, EmailLabel>> {
    const all = await this.getLabels();
    return new Map(
      all.filter((l) => labelIds.includes(l.id)).map((l) => [l.id, l]),
    );
  }

  async getLabelById(labelId: string): Promise<EmailLabel | null> {
    return (await this.getLabels()).find((l) => l.id === labelId) ?? null;
  }

  async getLabelByName(name: string): Promise<EmailLabel | null> {
    return (
      (await this.getLabels()).find(
        (l) => l.name.toLowerCase() === name.toLowerCase(),
      ) ?? null
    );
  }

  async createLabel(name: string): Promise<EmailLabel> {
    return toEmailLabel(await this.store.createLabel(name));
  }

  async updateLabel(labelId: string, update: EmailLabelUpdate): Promise<void> {
    await this.store.updateLabel(labelId, {
      name: update.name,
      color: update.color,
    });
  }

  async deleteLabel(labelId: string): Promise<void> {
    await this.store.deleteLabel(labelId);
  }

  async getOrCreateInboxZeroLabel(key: InboxZeroLabel): Promise<EmailLabel> {
    return this.createLabel(inboxZeroLabels[key].name);
  }

  async labelMessage(options: {
    messageId: string;
    labelId: string;
    labelName: string | null;
  }) {
    await this.addLabelToMessages([options.messageId], options.labelId);
    return { actualLabelId: options.labelId };
  }

  async removeThreadLabel(threadId: string, labelId: string): Promise<void> {
    await this.removeThreadLabels(threadId, [labelId]);
  }

  async removeThreadLabels(
    threadId: string,
    labelIds: string[],
  ): Promise<void> {
    const ids = await this.threadMessageIds(threadId);
    const inboxIds = await this.folderMessageIds(threadId, "inbox");
    for (const labelId of labelIds) {
      if (labelId === GmailLabel.UNREAD)
        await this.mailbox.setFlags(ids, { add: ["\\Seen"] });
      else if (labelId === GmailLabel.STARRED)
        await this.mailbox.setFlags(ids, { remove: ["\\Flagged"] });
      else if (labelId === GmailLabel.INBOX)
        await this.archiveMessages(inboxIds);
      else
        await this.store.removeMessageLabels(
          await this.keysForIds(ids),
          labelId,
        );
    }
  }

  // --- changing messages -------------------------------------------------

  async markMessagesReadState(
    messageIds: string[],
    read: boolean,
  ): Promise<void> {
    await this.mailbox.setFlags(
      messageIds,
      read ? { add: ["\\Seen"] } : { remove: ["\\Seen"] },
    );
  }

  async markMessagesStarredState(
    messageIds: string[],
    starred: boolean,
  ): Promise<void> {
    await this.mailbox.setFlags(
      messageIds,
      starred ? { add: ["\\Flagged"] } : { remove: ["\\Flagged"] },
    );
  }

  async starMessage(messageId: string): Promise<void> {
    await this.markMessagesStarredState([messageId], true);
  }

  async markRead(threadId: string): Promise<void> {
    await this.markReadThread(threadId, true);
  }

  async markReadThread(threadId: string, read: boolean): Promise<void> {
    await this.markMessagesReadState(
      await this.threadMessageIds(threadId),
      read,
    );
  }

  async archiveMessage(messageId: string): Promise<void> {
    await this.archiveMessages([messageId]);
  }

  async archiveMessages(messageIds: string[], labelId?: string): Promise<void> {
    const archive = await this.mailbox.roleFolder("archive", { create: true });
    await this.mailbox.moveMessages(messageIds, archive);
    if (labelId) await this.addLabelToMessages(messageIds, labelId);
  }

  async archiveThread(threadId: string): Promise<void> {
    await this.archiveMessages(await this.inboxMessageIds(threadId));
  }

  async archiveThreadWithLabel(
    threadId: string,
    _ownerEmail: string,
    labelId?: string,
  ): Promise<void> {
    const ids = await this.inboxMessageIds(threadId);
    await this.archiveMessages(ids, labelId);
  }

  async bulkArchiveThreads(
    threads: BulkArchiveThread[],
  ): Promise<BulkArchiveResult> {
    const result: BulkArchiveResult = {
      succeededThreadIds: [],
      failedThreadIds: [],
    };
    for (const thread of threads) {
      try {
        await this.archiveMessages(thread.messageIds);
        result.succeededThreadIds.push(thread.threadId);
      } catch (error) {
        this.logger.warn("Archiving a thread failed", {
          error: errorCode(error),
        });
        this.logger.trace("Archiving a thread failed", { error });
        result.failedThreadIds.push(thread.threadId);
      }
    }
    return result;
  }

  async bulkArchiveFromSenders(fromEmails: string[]): Promise<number> {
    return this.moveFromSenders(fromEmails, "archive");
  }

  async bulkArchiveSenderOrThrow(fromEmail: string): Promise<number> {
    return this.moveFromSenders([fromEmail], "archive");
  }

  async bulkTrashFromSenders(fromEmails: string[]): Promise<void> {
    await this.moveFromSenders(fromEmails, "trash");
  }

  async unarchiveMessages(messageIds: string[]): Promise<void> {
    await this.mailbox.moveMessages(
      messageIds,
      await this.mailbox.roleFolder("inbox"),
    );
  }

  async unarchiveThread(threadId: string): Promise<void> {
    await this.unarchiveMessages(
      await this.folderMessageIds(threadId, "archive"),
    );
  }

  async trashMessages(messageIds: string[]): Promise<void> {
    await this.mailbox.moveMessages(
      messageIds,
      await this.mailbox.roleFolder("trash", { create: true }),
    );
  }

  async trashThread(threadId: string): Promise<void> {
    await this.trashMessages(await this.threadMessageIds(threadId));
  }

  async untrashMessages(messageIds: string[]): Promise<void> {
    await this.mailbox.moveMessages(
      messageIds,
      await this.mailbox.roleFolder("inbox"),
    );
  }

  async untrashThread(threadId: string): Promise<void> {
    await this.untrashMessages(await this.folderMessageIds(threadId, "trash"));
  }

  async markSpam(threadId: string): Promise<void> {
    const junk = await this.mailbox.roleFolder("junk", { create: true });
    await this.mailbox.moveMessages(
      await this.threadMessageIds(threadId),
      junk,
    );
  }

  async markNotSpam(threadId: string): Promise<void> {
    await this.unarchiveMessages(await this.folderMessageIds(threadId, "junk"));
  }

  async moveThreadToFolder(
    threadId: string,
    _ownerEmail: string,
    folderName: string,
  ): Promise<void> {
    const folder = await this.getOrCreateFolderIdByName(folderName);
    await this.mailbox.moveMessages(
      await this.folderMessageIds(threadId, "inbox"),
      folder,
    );
  }

  // --- sending -----------------------------------------------------------

  async sendEmail(args: {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageText: string;
    attachments?: MailAttachment[];
  }): Promise<{ messageId: string }> {
    const result = await this.sendComposed({
      from: this.ownerEmail,
      to: args.to,
      cc: args.cc,
      bcc: args.bcc,
      subject: args.subject,
      messageText: args.messageText,
      messageHtml: `<html><body>${escapeHtml(args.messageText).replace(/\n/g, "<br>")}</body></html>`,
      attachments: args.attachments,
    });
    return { messageId: result.messageId };
  }

  async sendEmailWithHtml(
    body: SendEmailBody,
    options?: SendEmailOptions,
  ): Promise<{ messageId: string; threadId: string }> {
    const attachments = body.attachments?.map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.content, "base64"),
      contentType: a.contentType,
      contentDisposition: a.disposition,
      cid: a.contentId,
    }));
    if (body.providerDraftId) {
      const sent = await this.sendDraft(body.providerDraftId).catch((error) => {
        if (error instanceof SafeError) throw error;
        throw error;
      });
      return sent;
    }
    const replyTo = body.replyToEmail;
    return this.sendComposed(
      {
        from: body.from || this.ownerEmail,
        to: body.to,
        cc: body.cc,
        bcc: body.bcc,
        replyTo: body.replyTo,
        subject: body.subject,
        messageHtml: body.messageHtml,
        attachments,
        inReplyTo: replyTo?.headerMessageId
          ? {
              headerMessageId: replyTo.headerMessageId,
              references: replyTo.references,
            }
          : undefined,
      },
      options?.onAccepted,
    );
  }

  async replyToEmail(
    email: ParsedMessage,
    content: string,
    options?: {
      replyTo?: string;
      from?: string;
      cc?: string;
      bcc?: string;
      attachments?: MailAttachment[];
      finishHtml?: FinishOutgoingHtml;
      onAccepted?: OnSendAccepted;
    },
  ): Promise<{ messageId: string }> {
    const { html } = createReplyContent({
      textContent: content,
      htmlContent: renderReplyBodyHtml(content),
      message: email,
      timeZone: this.timeZone,
    });
    const result = await this.sendComposed(
      {
        from: options?.from || this.ownerEmail,
        to: email.headers["reply-to"] || email.headers.from,
        cc: options?.cc,
        bcc: options?.bcc,
        replyTo: options?.replyTo,
        subject: formatReplySubject(email.headers.subject),
        messageText: buildReplyMessageText({
          textContent: content,
          message: email,
          timeZone: this.timeZone,
        }),
        messageHtml: options?.finishHtml
          ? await options.finishHtml(html)
          : html,
        attachments: options?.attachments,
        inReplyTo: {
          headerMessageId: email.headers["message-id"] ?? "",
          references: email.headers.references,
        },
      },
      options?.onAccepted,
    );
    return { messageId: result.messageId };
  }

  async forwardEmail(
    email: ParsedMessage,
    args: {
      to: string;
      cc?: string;
      bcc?: string;
      content?: string;
      from?: string;
      finishHtml?: FinishOutgoingHtml;
      onAccepted?: OnSendAccepted;
    },
  ): Promise<{ messageId: string }> {
    if (!args.to?.trim())
      throw new SafeError("Recipient address is required for forwarding email");
    const files = [...(email.attachments ?? []), ...(email.inline ?? [])];
    const attachments: MailAttachment[] = [];
    for (const file of files) {
      const stored = await this.getAttachment(email.id, file.attachmentId);
      attachments.push({
        filename: file.filename,
        content: Buffer.from(stored.data, "base64"),
        contentType: file.mimeType,
      });
    }
    const html = forwardEmailHtml({
      content: args.content ?? "",
      message: email,
      timeZone: this.timeZone,
    });
    const result = await this.sendComposed(
      {
        from: args.from || this.ownerEmail,
        to: args.to,
        cc: args.cc,
        bcc: args.bcc,
        subject: forwardEmailSubject(email.headers.subject),
        messageText: forwardEmailText({
          content: args.content ?? "",
          message: email,
          timeZone: this.timeZone,
        }),
        messageHtml: args.finishHtml ? await args.finishHtml(html) : html,
        attachments,
      },
      args.onAccepted,
    );
    return { messageId: result.messageId };
  }

  /**
   * Sends once, runs `onAccepted` as soon as the server took the letter, then
   * files a copy in Sent unless the server already did. Once the SMTP server
   * took the data nothing here runs the send again.
   */
  private async sendComposed(
    input: Parameters<typeof composeMail>[0],
    onAccepted?: OnSendAccepted,
  ) {
    ensureEmailSendingEnabled();
    const mail = await composeMail(input);
    await submitMail({
      settings: this.settings,
      network: this.network,
      raw: mail.forSending,
      envelope: mail.envelope,
      logger: this.logger,
    });
    if (onAccepted) {
      const threadId = await this.threadIdFor(null, mail.messageId, input);
      await onAccepted({ messageId: mail.messageId, threadId }).catch(
        (error) => {
          // The letter is sent; a failed mark must not look like a failed send.
          this.logger.warn("Could not record the accepted send", {
            error: errorCode(error),
          });
          this.logger.trace("Could not record the accepted send", { error });
        },
      );
    }
    const messageId = await this.fileSentCopy(mail.messageId, mail.forStoring);
    return {
      messageId: messageId ?? mail.messageId,
      threadId: await this.threadIdFor(messageId, mail.messageId, input),
    };
  }

  private async fileSentCopy(
    headerMessageId: string,
    raw: Buffer,
  ): Promise<string | null> {
    let sent: string | null = null;
    try {
      sent = await this.mailbox.maybeRoleFolder("sent");
      if (!sent) return null;
      const folder = sent;
      // A second copy in Sent is better than none, so a failed lookup files one.
      const existing = await this.mailbox
        .findByHeaderMessageId(sent, headerMessageId)
        .catch((error) => {
          this.logger.warn("Could not look for the sent copy", {
            error: errorCode(error),
            folder: folderLogId(folder),
          });
          this.logger.trace("Could not look for the sent copy", { error });
          return null;
        });
      if (existing) return existing;
      const stored = await this.mailbox.append(
        sent,
        raw,
        ["\\Seen"],
        headerMessageId,
      );
      if (stored) await this.mailbox.readMessages([stored], "metadata");
      return stored;
    } catch (error) {
      // The message is sent; failing to file the copy must not look like a failed send.
      this.logger.warn("Could not file a copy of the sent message", {
        error: errorCode(error),
        ...(sent ? { folder: folderLogId(sent) } : {}),
      });
      this.logger.trace("Could not file a copy of the sent message", { error });
      return null;
    }
  }

  private async threadIdFor(
    storedId: string | null,
    headerMessageId: string,
    input: Parameters<typeof composeMail>[0],
  ) {
    if (storedId) {
      const row = await this.store.getRow(storedId);
      if (row) return row.threadId;
    }
    return threadIdForRoot(
      input.inReplyTo?.references?.split(/\s+/)[0] ||
        input.inReplyTo?.headerMessageId ||
        headerMessageId,
    );
  }

  // --- drafts ------------------------------------------------------------

  async createDraft(params: {
    to: string;
    from?: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageHtml: string;
    replyToMessageId?: string;
    replyHeaders?: { headerMessageId: string; references?: string };
  }): Promise<{ id: string }> {
    let inReplyTo = params.replyHeaders;
    if (!inReplyTo && params.replyToMessageId) {
      const original = await this.mailbox
        .readMessage(params.replyToMessageId, "metadata")
        .catch(() => null);
      if (original?.headers["message-id"]) {
        inReplyTo = {
          headerMessageId: original.headers["message-id"],
          references: original.headers.references,
        };
      }
    }
    const mail = await composeMail({
      from: params.from || this.ownerEmail,
      to: params.to,
      cc: params.cc,
      bcc: params.bcc,
      subject: params.subject,
      messageHtml: params.messageHtml,
      inReplyTo,
      isDraft: true,
    });
    const drafts = await this.mailbox.roleFolder("drafts", { create: true });
    await this.mailbox.append(
      drafts,
      mail.forStoring,
      ["\\Draft", "\\Seen"],
      mail.messageId,
    );
    return { id: encodeDraftId(mail.messageId) };
  }

  async draftEmail(
    email: ParsedMessage,
    args: {
      to?: string;
      subject?: string;
      content: string;
      cc?: string;
      bcc?: string;
      attachments?: MailAttachment[];
    },
    userEmail: string,
  ): Promise<{ draftId: string }> {
    const { html } = createReplyContent({
      textContent: args.content,
      htmlContent: renderReplyBodyHtml(args.content),
      message: email,
      timeZone: this.timeZone,
    });
    const recipients = buildReplyAllRecipients(
      email.headers,
      args.to,
      userEmail,
    );
    const cc = mergeAndDedupeRecipients(recipients.cc, args.cc);
    const mail = await composeMail({
      from: this.ownerEmail,
      to: recipients.to,
      cc: formatCcList(cc),
      bcc: formatCcList(mergeAndDedupeRecipients([], args.bcc)),
      subject: args.subject || email.headers.subject,
      messageText: buildReplyMessageText({
        textContent: args.content,
        message: email,
        timeZone: this.timeZone,
      }),
      messageHtml: html,
      attachments: args.attachments,
      inReplyTo: {
        headerMessageId: email.headers["message-id"] ?? "",
        references: email.headers.references,
      },
      isDraft: true,
    });
    const drafts = await this.mailbox.roleFolder("drafts", { create: true });
    await this.mailbox.append(
      drafts,
      mail.forStoring,
      ["\\Draft", "\\Seen"],
      mail.messageId,
    );
    return { draftId: encodeDraftId(mail.messageId) };
  }

  async getDraft(
    draftId: string,
  ): Promise<(ParsedMessage & { draftVersion?: string }) | null> {
    const id = await this.resolveDraft(draftId);
    if (!id) return null;
    return this.mailbox.readMessage(id).catch((error) => {
      if (error instanceof ImapMessageNotFoundError) return null;
      throw error;
    });
  }

  async getDraftReferenceForMessage(messageId: string) {
    const row = await this.store.getRow(messageId);
    if (!row?.headerMessageId) return null;
    const drafts = await this.mailbox.maybeRoleFolder("drafts");
    if (!drafts || row.folder !== drafts) return null;
    return { id: encodeDraftId(row.headerMessageId) };
  }

  async updateDraft(
    draftId: string,
    params: {
      messageHtml?: string;
      subject?: string;
      to?: string;
      from?: string;
      cc?: string;
      bcc?: string;
    },
  ): Promise<void> {
    await this.rewriteDraft(draftId, { params });
  }

  async deleteDraft(draftId: string): Promise<boolean> {
    const id = await this.resolveDraft(draftId);
    if (!id) return false;
    await this.mailbox.deleteForever([id]);
    return true;
  }

  async sendDraft(
    draftId: string,
  ): Promise<{ messageId: string; threadId: string }> {
    ensureEmailSendingEnabled();
    const id = await this.resolveDraft(draftId);
    if (!id)
      throw new SafeError(
        "This draft is no longer available. Check Sent before trying again.",
      );
    const stored = await this.mailbox.getSource(id);
    const parsed = await parseMessageSource(
      stored,
      { id, threadId: "", labelIds: [] },
      {},
    );
    const redirectedSource = redirectRawMessageToEmailTestSink(
      stored.toString("latin1"),
    );
    const outgoing = Buffer.from(redirectedSource, "latin1");
    const sent = await parseMessageSource(
      outgoing,
      { id, threadId: "", labelIds: [] },
      {},
    );
    const recipients = [sent.headers.to, sent.headers.cc, sent.headers.bcc]
      .flatMap((list) => (list ? splitRecipientList(list) : []))
      .map((a) => extractEmailAddress(a))
      .filter(Boolean);
    await submitMail({
      settings: this.settings,
      network: this.network,
      raw: withoutBccHeader(outgoing),
      envelope: {
        from: extractEmailAddress(parsed.headers.from),
        to: [...new Set(recipients)],
      },
      logger: this.logger,
    });
    const headerMessageId = parsed.headers["message-id"] ?? "";
    const sentId = await this.fileSentCopy(headerMessageId, stored);
    await this.mailbox.deleteForever([id]).catch((error) => {
      const draftFolder = decodeMessageId(id)?.folder;
      this.logger.warn("Could not remove the sent draft", {
        error: errorCode(error),
        ...(draftFolder ? { folder: folderLogId(draftFolder) } : {}),
      });
      this.logger.trace("Could not remove the sent draft", { error });
    });
    const row = sentId ? await this.store.getRow(sentId) : null;
    return {
      messageId: sentId ?? headerMessageId,
      threadId: row?.threadId ?? threadIdForRoot(headerMessageId),
    };
  }

  async getDraftAttachments(
    draftId: string,
  ): Promise<DraftAttachmentsResult | null> {
    const draft = await this.getDraft(draftId);
    if (!draft) return null;
    return {
      messageId: draft.id,
      attachments: (draft.attachments ?? []).map((a) => ({
        id: a.attachmentId,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        disposition: "attachment" as const,
        messageId: draft.id,
        providerAttachmentId: a.attachmentId,
      })),
    };
  }

  async addDraftAttachment(
    draftId: string,
    attachment: { filename: string; mimeType?: string; content: Buffer },
  ): Promise<DraftAttachmentsResult & { attachmentId: string }> {
    await this.rewriteDraft(draftId, {
      addAttachment: {
        filename: attachment.filename,
        content: attachment.content,
        contentType: attachment.mimeType,
      },
    });
    const attachments = (await this.readBackAttachments(draftId)) ?? {
      messageId: "",
      attachments: [],
    };
    const added = attachments.attachments.at(-1);
    return { ...attachments, attachmentId: added?.id ?? "" };
  }

  async removeDraftAttachment(
    draftId: string,
    attachmentId: string,
  ): Promise<DraftAttachmentsResult> {
    await this.rewriteDraft(draftId, { removeAttachmentId: attachmentId });
    return (
      (await this.readBackAttachments(draftId)) ?? {
        messageId: "",
        attachments: [],
      }
    );
  }

  // The change is stored: a failed read afterwards must not look like a
  // failed change, which a retry would make twice.
  private readBackAttachments(draftId: string) {
    return this.getDraftAttachments(draftId).catch((error) => {
      const draftFolder = decodeMessageId(draftId)?.folder;
      this.logger.warn("Could not read the draft back", {
        error: errorCode(error),
        ...(draftFolder ? { folder: folderLogId(draftFolder) } : {}),
      });
      this.logger.trace("Could not read the draft back", { error });
      return null;
    });
  }

  startDraftAttachmentUpload(): never {
    throw new ImapUnsupportedError(
      "Uploading large draft attachments in pieces",
    );
  }

  // --- things IMAP cannot do ---------------------------------------------

  blockUnsubscribedEmail(): never {
    throw new ImapUnsupportedError("Blocking senders");
  }

  createAutoArchiveFilter(): never {
    throw new ImapUnsupportedError("Server-side filters");
  }

  createFilter(): never {
    throw new ImapUnsupportedError("Server-side filters");
  }

  deleteFilter(): never {
    throw new ImapUnsupportedError("Server-side filters");
  }

  getFiltersList(): never {
    throw new ImapUnsupportedError("Server-side filters");
  }

  getContactPhotos(): never {
    throw new ImapUnsupportedError("Contact photos");
  }

  getSnoozeFolderIds(): never {
    throw new ImapUnsupportedError("Snooze folders");
  }

  async searchContacts() {
    // Address books are CardDAV, which is not part of this connection.
    return [];
  }

  async getSendAsAddresses() {
    return [];
  }

  async getForwardingAddresses(): Promise<string[]> {
    return [];
  }

  async getSignatures(): Promise<EmailSignature[]> {
    return [];
  }

  async watchEmails() {
    // No push: new mail is read by the sync job.
    return null;
  }

  async unwatchEmails(): Promise<void> {}

  async syncLocalMail() {
    return {
      status: "unsupported" as const,
      strategy: this.localMailSyncStrategy,
    };
  }

  async getMailboxSyncPage(options: {
    after?: Date;
    cursor?: string;
    folderId?: string;
    limit: number;
    includeBodies?: boolean;
  }): Promise<MailboxSyncPage> {
    const folder = options.folderId ?? (await this.mailbox.roleFolder("inbox"));
    const page = await this.mailbox.listFolder(folder, {
      criteria: toImapSearch({ after: options.after }),
      limit: options.limit,
      cursor: options.cursor,
      format: options.includeBodies ? "full" : "metadata",
    });
    return {
      cursor: page.nextPageToken ?? "",
      deletedMessageIds: [],
      hasMore: Boolean(page.nextPageToken),
      reset: !options.cursor,
      upsertedMessages: page.messages,
    };
  }

  // --- helpers -----------------------------------------------------------

  private async listRole(role: FolderRole, options: { limit: number }) {
    const folder = await this.mailbox.maybeRoleFolder(role);
    if (!folder) return { messages: [] as ParsedMessage[] };
    return this.mailbox.listFolder(folder, { limit: options.limit });
  }

  private async defaultListFolder() {
    return this.mailbox.roleFolder("inbox");
  }

  private async toOutlookFolder(folder: FolderEntry): Promise<OutlookFolder> {
    const counts = await this.mailbox.folderCounts(folder.path);
    return {
      id: folder.path,
      displayName: folder.name,
      childFolders: [],
      totalItemCount: counts.total,
      unreadItemCount: counts.unread,
    };
  }

  private async threadMessages(
    threadId: string,
    includeDrafts = false,
  ): Promise<ParsedMessage[]> {
    const rows = await this.store.getRowsByThread(threadId);
    const messages = await this.mailbox.readMessages(
      rows.map((r) => r.messageId),
      "full",
    );
    return messages
      .filter((m) => includeDrafts || !m.labelIds?.includes(GmailLabel.DRAFT))
      .sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
  }

  // A draft is stored again as a new message with the same Message-ID, so
  // everything the edit does not touch (reply headers, attachments, a
  // plain-text body) is carried over from the stored one.
  private async rewriteDraft(
    draftId: string,
    edit: {
      params?: {
        messageHtml?: string;
        subject?: string;
        to?: string;
        from?: string;
        cc?: string;
        bcc?: string;
      };
      addAttachment?: MailAttachment;
      removeAttachmentId?: string;
    },
  ) {
    const id = await this.resolveDraft(draftId);
    if (!id) throw new SafeError("This draft is no longer available.");
    const current = await this.mailbox.readMessage(id);
    const attachments: MailAttachment[] = [];
    for (const file of current.attachments ?? []) {
      if (file.attachmentId === edit.removeAttachmentId) continue;
      const stored = await this.getAttachment(id, file.attachmentId);
      attachments.push({
        filename: file.filename,
        content: Buffer.from(stored.data, "base64"),
        contentType: file.mimeType,
      });
    }
    if (edit.addAttachment) attachments.push(edit.addAttachment);
    const params = edit.params ?? {};
    const keepsText = params.messageHtml === undefined && !current.textHtml;
    const mail = await composeMail({
      from: params.from ?? current.headers.from,
      to: params.to ?? current.headers.to,
      cc: params.cc ?? current.headers.cc,
      bcc: params.bcc ?? current.headers.bcc,
      subject: params.subject ?? current.headers.subject,
      messageHtml:
        params.messageHtml ??
        current.textHtml ??
        `<html><body>${escapeHtml(current.textPlain ?? "").replace(/\n/g, "<br>")}</body></html>`,
      messageText: keepsText ? (current.textPlain ?? "") : undefined,
      messageId: current.headers["message-id"],
      attachments,
      inReplyTo: parentOf(current),
      isDraft: true,
    });
    const drafts = await this.mailbox.roleFolder("drafts", { create: true });
    await this.mailbox.append(
      drafts,
      mail.forStoring,
      ["\\Draft", "\\Seen"],
      mail.messageId,
    );
    await this.mailbox.deleteForever([id]);
  }

  private async threadMessageIds(threadId: string) {
    return (await this.store.getRowsByThread(threadId)).map((r) => r.messageId);
  }

  private async inboxMessageIds(threadId: string) {
    return this.folderMessageIds(threadId, "inbox");
  }

  // Sent copies and drafts of a thread stay where they are.
  private async folderMessageIds(threadId: string, role: FolderRole) {
    const folders = await this.mailbox.listFolders();
    const folder = folders.find((f) => f.role === role)?.path;
    if (!folder) return [];
    return (await this.store.getRowsByThread(threadId))
      .filter((r) => r.folder === folder)
      .map((r) => r.messageId);
  }

  private async moveFromSenders(
    fromEmails: string[],
    target: "archive" | "trash",
  ) {
    const inbox = await this.mailbox.roleFolder("inbox");
    const folder = await this.mailbox.roleFolder(target, { create: true });
    let moved = 0;
    for (const sender of fromEmails) {
      const uids = await this.mailbox.searchUids(
        inbox,
        toImapSearch({ from: sender }),
      );
      const page = await this.mailbox.listFolder(inbox, {
        criteria: { uid: uids.join(","), from: sender },
        limit: uids.length || 1,
        format: "metadata",
      });
      const result = await this.mailbox.moveMessages(
        page.messages.map((m) => m.id),
        folder,
      );
      moved += result.size;
    }
    return moved;
  }

  private async keysForIds(ids: string[]) {
    const keys: string[] = [];
    for (const id of ids) {
      const row = await this.store.getRow(id);
      if (row) keys.push(labelKey(row));
    }
    return keys;
  }

  private async addLabelToMessages(ids: string[], labelId: string) {
    if (labelId === GmailLabel.UNREAD)
      return this.mailbox.setFlags(ids, { remove: ["\\Seen"] });
    if (labelId === GmailLabel.STARRED)
      return this.mailbox.setFlags(ids, { add: ["\\Flagged"] });
    await this.store.addMessageLabels(await this.keysForIds(ids), labelId);
  }

  private async idsForKeys(keys: string[]) {
    const ids = new Set<string>();
    const wanted = new Set(keys);
    for (const row of await this.store.searchIndex({ limit: 5000 })) {
      if (wanted.has(labelKey(row))) ids.add(row.messageId);
    }
    return ids;
  }

  private async resolveDraft(draftId: string): Promise<string | null> {
    const headerMessageId = decodeDraftId(draftId);
    const drafts = await this.mailbox.maybeRoleFolder("drafts");
    if (!(headerMessageId && drafts)) return null;
    return this.mailbox.findByHeaderMessageId(drafts, headerMessageId);
  }
}

// composeMail adds the parent to References itself, so the stored list is
// handed back without it.
function parentOf(message: ParsedMessage) {
  const parent = message.headers["in-reply-to"];
  if (!parent) return;
  const earlier = (message.headers.references ?? "")
    .split(/\s+/)
    .filter(Boolean);
  if (earlier.at(-1) === parent) earlier.pop();
  return { headerMessageId: parent, references: earlier.join(" ") };
}

function encodeDraftId(headerMessageId: string) {
  return DRAFT_PREFIX + Buffer.from(headerMessageId).toString("base64url");
}

function decodeDraftId(draftId: string): string | null {
  if (!draftId.startsWith(DRAFT_PREFIX)) return null;
  return Buffer.from(draftId.slice(DRAFT_PREFIX.length), "base64url").toString(
    "utf8",
  );
}

function toEmailLabel(label: {
  id: string;
  name: string;
  color: { backgroundColor: string; textColor: string } | null;
}): EmailLabel {
  return {
    id: label.id,
    name: label.name,
    type: "user",
    color: label.color ?? undefined,
  };
}

function toThread(threadId: string, messages: ParsedMessage[]): EmailThread {
  return { id: threadId, messages, snippet: messages.at(-1)?.snippet ?? "" };
}

function groupIntoThreads(messages: ParsedMessage[]): EmailThread[] {
  const byThread = new Map<string, ParsedMessage[]>();
  for (const message of messages) {
    byThread.set(message.threadId, [
      ...(byThread.get(message.threadId) ?? []),
      message,
    ]);
  }
  return [...byThread].map(([id, list]) =>
    toThread(
      id,
      list.sort((a, b) => Number(a.internalDate) - Number(b.internalDate)),
    ),
  );
}

function hasNonAscii(criteria: MailCriteria) {
  return [criteria.text, criteria.from, criteria.to, criteria.subject].some(
    (v) =>
      // biome-ignore lint/suspicious/noControlCharactersInRegex: tests for bytes outside ASCII
      v ? /[^\x00-\x7f]/.test(v) : false,
  );
}

function escapeHtml(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function isImapMessageId(id: string) {
  return decodeMessageId(id) !== null;
}
