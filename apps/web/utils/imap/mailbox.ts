import { Readable } from "node:stream";
import type {
  FetchMessageObject,
  ImapFlow,
  MailboxLockObject,
  SearchObject,
} from "imapflow";
import type { Logger } from "@/utils/logger";
import type { ParsedMessage } from "@/utils/types";
import { GmailLabel } from "@/utils/gmail/label";
import type { ClientSource } from "@/utils/imap/client-source";
import {
  errorCode,
  folderLogId,
  ImapBodyMissingError,
  ImapConnectionError,
  ImapReadRefusedError,
  isImapReadRefusal,
} from "@/utils/imap/errors";
import {
  detectFolderRoles,
  type FolderRole,
  roleOfFolder,
} from "@/utils/imap/folders";
import {
  decodeMessageId,
  encodeMessageId,
  ImapMessageNotFoundError,
  type ImapMessageRef,
} from "@/utils/imap/ids";
import { listAttachmentLeaves, parseMessageSource } from "@/utils/imap/mime";
import type { ImapStore, IndexRow } from "@/utils/imap/store";
import { assignThreadId, parseMessageIdList } from "@/utils/imap/threading";

export type FolderEntry = {
  path: string;
  name: string;
  role: FolderRole | null;
  specialUse?: string;
};

export type ReadFormat = "full" | "metadata";

/** Only the first bytes of each message are read for a list row. */
const METADATA_SOURCE_BYTES = 24_576;
const FETCH_BATCH = 100;

export class ImapMailbox {
  private readonly source: ClientSource;
  private readonly store: ImapStore;
  private readonly logger: Logger;
  private folders: FolderEntry[] | null = null;

  constructor(deps: {
    source: ClientSource;
    store: ImapStore;
    logger: Logger;
  }) {
    this.source = deps.source;
    this.store = deps.store;
    this.logger = deps.logger;
  }

  async listFolders(refresh = false): Promise<FolderEntry[]> {
    if (this.folders && !refresh) return this.folders;
    const entries = await this.source.use((client) => client.list());
    const infos = entries
      .filter(
        (entry) =>
          !entry.flags.has("\\Noselect") && !entry.flags.has("\\NonExistent"),
      )
      .map((entry) => ({
        path: entry.path,
        name: entry.name,
        specialUse: entry.specialUse,
      }));
    // Every mailbox has an INBOX, so an answer without folders is not one.
    if (infos.length === 0) throw new ImapReadRefusedError();
    const roles = detectFolderRoles(infos);
    this.folders = infos.map((info) => ({
      ...info,
      role: roleOfFolder(roles, info.path),
    }));
    return this.folders;
  }

  async roleFolder(
    role: FolderRole,
    options: { create?: boolean } = {},
  ): Promise<string> {
    const found = (await this.listFolders()).find((f) => f.role === role);
    if (found) return found.path;
    if (!options.create) {
      throw new Error(`This mailbox has no ${role} folder`);
    }
    const name =
      role === "junk" ? "Junk" : role[0]?.toUpperCase() + role.slice(1);
    await this.source.use((client) => client.mailboxCreate(name));
    await this.listFolders(true);
    return name;
  }

  async createFolder(path: string) {
    await this.source.use((client) => client.mailboxCreate(path));
    await this.listFolders(true);
  }

  async renameFolder(path: string, name: string) {
    await this.source.use((client) => client.mailboxRename(path, name));
    await this.listFolders(true);
  }

  async deleteFolder(path: string) {
    await this.source.use((client) => client.mailboxDelete(path));
    await this.listFolders(true);
  }

  async maybeRoleFolder(role: FolderRole): Promise<string | null> {
    return (
      (await this.listFolders()).find((f) => f.role === role)?.path ?? null
    );
  }

  /**
   * A count the server refused or left out is unknown, never 0. A lost
   * connection still throws.
   */
  async folderCounts(
    path: string,
  ): Promise<{ total?: number; unread?: number }> {
    return this.source.use(async (client) => {
      const status = await client
        .status(path, { messages: true, unseen: true })
        .catch((error) => {
          if (!isImapReadRefusal(error)) throw error;
          return null;
        });
      if (!status) {
        throwIfConnectionLost(client);
        this.logger.warn("The mail server refused a folder's counts", {
          error: "read_refused",
          folder: folderLogId(path),
        });
        return {};
      }
      return { total: status.messages, unread: status.unseen };
    });
  }

  /**
   * Reads the messages the ids name. An id from before a UIDVALIDITY change is
   * skipped, and so is a folder that does not exist, unless `strict`: then
   * both throw, so a caller that moves on after the read knows it was done.
   * A strict read also throws ImapBodyMissingError for a message the server
   * answers without its body while it is still there, unless
   * `acceptHeadersOnly`: then such a message is read from its headers alone
   * and stored as incomplete; one the server gives no headers for either is
   * left out.
   */
  async readMessages(
    ids: string[],
    format: ReadFormat = "full",
    options: { strict?: boolean; acceptHeadersOnly?: boolean } = {},
  ): Promise<ParsedMessage[]> {
    const byFolder = new Map<string, ImapMessageRef[]>();
    for (const id of ids) {
      const ref = decodeMessageId(id);
      if (!ref) continue;
      byFolder.set(ref.folder, [...(byFolder.get(ref.folder) ?? []), ref]);
    }
    const out = new Map<string, ParsedMessage>();
    for (const [folder, refs] of byFolder) {
      const messages = await this.fetchFolder(folder, refs, format, options);
      for (const message of messages) out.set(message.id, message);
    }
    return ids
      .map((id) => out.get(id))
      .filter((m): m is ParsedMessage => Boolean(m));
  }

  async readMessage(
    id: string,
    format: ReadFormat = "full",
  ): Promise<ParsedMessage> {
    const [message] = await this.readMessages([id], format);
    if (!message) throw new ImapMessageNotFoundError();
    return message;
  }

  private async fetchFolder(
    folder: string,
    refs: ImapMessageRef[],
    format: ReadFormat,
    options: { strict?: boolean; acceptHeadersOnly?: boolean },
  ): Promise<ParsedMessage[]> {
    const strict = options.strict ?? false;
    const fetched = await this.source.use(async (client) => {
      const lock = await getLock(client, folder);
      if (!lock) {
        if (strict) throw new ImapReadRefusedError();
        return null;
      }
      try {
        const validity = Number(
          client.mailbox ? client.mailbox.uidValidity : 0,
        );
        const wanted = refs.filter((ref) => ref.uidValidity === validity);
        if (strict && wanted.length !== refs.length) {
          throw new ImapReadRefusedError();
        }
        if (wanted.length === 0)
          return { validity, messages: [], headersOnly: new Set<number>() };
        const messages: FetchMessageObject[] = [];
        for (let i = 0; i < wanted.length; i += FETCH_BATCH) {
          const batch = wanted
            .slice(i, i + FETCH_BATCH)
            .map((r) => r.uid)
            .join(",");
          for await (const message of client.fetch(
            batch,
            {
              uid: true,
              flags: true,
              internalDate: true,
              bodyStructure: true,
              emailId: true,
              source:
                format === "full" ? true : { maxLength: METADATA_SOURCE_BYTES },
            },
            { uid: true },
          )) {
            messages.push(message);
          }
          // A FETCH that lost its folder with the connection can end quietly.
          throwIfConnectionLost(client);
        }
        const headersOnly = strict
          ? await completeBodies(client, messages, options.acceptHeadersOnly)
          : new Set<number>();
        return { validity, messages, headersOnly };
      } finally {
        lock.release();
      }
    });
    if (!fetched) return [];
    return this.mapMessages(
      folder,
      fetched.validity,
      fetched.messages,
      fetched.headersOnly,
    );
  }

  /** `headersOnly`: UIDs whose source is their headers alone. */
  async mapMessages(
    folder: string,
    uidValidity: number,
    messages: FetchMessageObject[],
    headersOnly: ReadonlySet<number> = new Set(),
  ): Promise<ParsedMessage[]> {
    const roles = await this.currentRoles();
    const role = roleOfFolder(roles, folder);
    const parsedList: ParsedMessage[] = [];
    const newRows: IndexRow[] = [];
    const keysByMessage = new Map<string, string>();

    for (const message of messages) {
      if (!message.source) continue;
      const id = encodeMessageId({ folder, uidValidity, uid: message.uid });
      const existing = await this.store.getRow(id);
      const base = await parseMessageSource(
        message.source,
        {
          id,
          threadId: existing?.threadId ?? "",
          labelIds: [],
          historyId: String(message.modseq ?? 0),
        },
        {
          internalDate: message.internalDate as Date | undefined,
          bodyStructure: message.bodyStructure,
        },
      );
      const headers = base.headers;
      let threadId = existing?.threadId;
      if (!threadId) {
        const linked = [
          headers["message-id"],
          ...parseMessageIdList(headers["in-reply-to"]),
          ...parseMessageIdList(headers.references),
        ].filter((v): v is string => Boolean(v));
        const known = [
          ...(await this.store.findKnownByHeaderIds(linked)),
          ...newRows.map((r) => ({
            messageId: r.headerMessageId,
            inReplyTo: r.inReplyTo,
            references: r.referencesText,
            threadId: r.threadId,
          })),
        ];
        const assigned = assignThreadId(
          {
            messageId: headers["message-id"],
            inReplyTo: headers["in-reply-to"],
            references: headers.references,
          },
          known,
        );
        threadId = assigned.threadId;
        if (assigned.mergedThreadIds.length > 0) {
          await this.store.mergeThreads(assigned.mergedThreadIds, threadId);
        }
      }
      const row: IndexRow = {
        messageId: id,
        folder,
        uidValidity,
        uid: message.uid,
        objectId: message.emailId ?? null,
        headerMessageId: headers["message-id"] ?? null,
        inReplyTo: headers["in-reply-to"] ?? null,
        referencesText: headers.references ?? null,
        threadId,
        subject: headers.subject,
        fromText: headers.from,
        toText: headers.to,
        internalDate: new Date(Number(base.internalDate)),
        hasAttachment: listAttachmentLeaves(message.bodyStructure).length > 0,
        bodyMissing: headersOnly.has(message.uid),
      };
      newRows.push(row);
      keysByMessage.set(id, labelKey(row));
      const flags = message.flags ?? new Set<string>();
      parsedList.push({
        ...base,
        threadId,
        hasAttachment: row.hasAttachment,
        labelIds: systemLabelIds(role, flags),
        parentFolderId: folder,
      });
    }
    await this.store.upsertIndexRows(newRows);
    const customLabels = await this.store.getMessageLabelIds([
      ...keysByMessage.values(),
    ]);
    for (const message of parsedList) {
      const custom =
        customLabels.get(keysByMessage.get(message.id) ?? "") ?? [];
      message.labelIds = [...(message.labelIds ?? []), ...custom];
    }
    return parsedList;
  }

  private async currentRoles() {
    return detectFolderRoles(
      (await this.listFolders()).map((f) => ({
        path: f.path,
        specialUse: f.specialUse,
      })),
    );
  }

  /** Newest first, a page at a time. The cursor is the last UID of the previous page. */
  async listFolder(
    folder: string,
    options: {
      criteria?: SearchObject;
      limit: number;
      cursor?: string;
      format?: ReadFormat;
    },
  ): Promise<{ messages: ParsedMessage[]; nextPageToken?: string }> {
    const cursor = options.cursor ? decodeCursor(options.cursor) : null;
    const found = await this.source.use(async (client) => {
      const lock = await getLock(client, folder);
      if (!lock) return { validity: 0, uids: [] as number[] };
      try {
        const uids = await searchFolder(client, {
          deleted: false,
          ...options.criteria,
        });
        return {
          validity: Number(client.mailbox ? client.mailbox.uidValidity : 0),
          uids,
        };
      } finally {
        lock.release();
      }
    });
    const sorted = [...found.uids].sort((a, b) => b - a);
    const startAt =
      cursor && cursor.folder === folder
        ? sorted.findIndex((u) => u < cursor.uid)
        : 0;
    const remaining = startAt === -1 ? [] : sorted.slice(startAt);
    const page = remaining.slice(0, options.limit);
    const ids = page.map((uid) =>
      encodeMessageId({ folder, uidValidity: found.validity, uid }),
    );
    const messages = await this.readMessages(ids, options.format ?? "metadata");
    const last = page.at(-1);
    return {
      messages,
      nextPageToken:
        remaining.length > page.length && last !== undefined
          ? encodeCursor({ folder, uid: last })
          : undefined,
    };
  }

  async searchUids(folder: string, criteria: SearchObject): Promise<number[]> {
    return this.source.use(async (client) => {
      const lock = await getLock(client, folder);
      if (!lock) return [];
      try {
        return await searchFolder(client, criteria);
      } finally {
        lock.release();
      }
    });
  }

  async setFlags(ids: string[], change: { add?: string[]; remove?: string[] }) {
    await this.eachFolder(ids, async (client, uids) => {
      if (change.add?.length)
        await client.messageFlagsAdd(uids, change.add, { uid: true });
      if (change.remove?.length)
        await client.messageFlagsRemove(uids, change.remove, { uid: true });
    });
  }

  /**
   * Moves messages to another folder and returns each message's new id. Uses
   * MOVE where the server has it. Otherwise it copies, flags only those
   * messages \Deleted and expunges them with UID EXPUNGE; without UIDPLUS the
   * originals stay flagged and nothing is expunged, since a plain EXPUNGE
   * would also remove other messages the person had marked.
   */
  async moveMessages(
    ids: string[],
    target: string,
  ): Promise<Map<string, string>> {
    const moved = new Map<string, string>();
    const byFolder = groupByFolder(ids);
    for (const [folder, refs] of byFolder) {
      if (folder === target) continue;
      const result = await this.source.use(async (client) => {
        const lock = await getLock(client, folder);
        if (!lock) return null;
        try {
          const validity = Number(
            client.mailbox ? client.mailbox.uidValidity : 0,
          );
          const uids = refs
            .filter((r) => r.uidValidity === validity)
            .map((r) => r.uid);
          if (uids.length === 0) return null;
          const range = uids.join(",");
          // Without UIDPLUS the server names no new numbers; keep the
          // Message-IDs to find the copies in the target afterwards.
          const headerIds = new Map<number, string>();
          if (!client.capabilities.has("UIDPLUS")) {
            for await (const m of client.fetch(
              range,
              { uid: true, headers: ["message-id"] },
              { uid: true },
            )) {
              const found = /^message-id:\s*(\S+)/im.exec(
                m.headers?.toString("utf8") ?? "",
              );
              if (found?.[1]) headerIds.set(m.uid, found[1]);
            }
            throwIfConnectionLost(client);
          }
          if (client.capabilities.has("MOVE")) {
            const moveResult = await client.messageMove(range, target, {
              uid: true,
            });
            return moveResult && { ...moveResult, headerIds };
          }
          const copied = await client.messageCopy(range, target, { uid: true });
          if (copied) {
            await client.messageFlagsAdd(range, ["\\Deleted"], { uid: true });
            if (client.capabilities.has("UIDPLUS")) {
              await client.messageDelete(range, { uid: true });
            }
          }
          return copied && { ...copied, headerIds };
        } finally {
          lock.release();
        }
      });
      if (!result) continue;
      if (!result.uidMap) {
        // The server named no new numbers: read the target to find them.
        for (const ref of refs) {
          const headerId = result.headerIds.get(ref.uid);
          if (!headerId) continue;
          // The message is moved; one that cannot be found stays unmapped.
          const found = await this.findByHeaderMessageId(
            target,
            headerId,
          ).catch((error) => {
            this.logger.warn("Could not find a moved message", {
              error: errorCode(error),
              folder: folderLogId(target),
            });
            this.logger.trace("Could not find a moved message", { error });
            return null;
          });
          if (found) moved.set(encodeMessageId(ref), found);
        }
        continue;
      }
      for (const [from, to] of result.uidMap) {
        moved.set(
          encodeMessageId({
            folder,
            uidValidity: refs[0]?.uidValidity ?? 0,
            uid: from,
          }),
          encodeMessageId({
            folder: target,
            uidValidity: Number(result.uidValidity),
            uid: to,
          }),
        );
      }
    }
    await this.followMoves(moved, target);
    return moved;
  }

  private async followMoves(moved: Map<string, string>, target: string) {
    if (moved.size === 0) return;
    const renames: Array<{ from: string; to: string }> = [];
    const rows: IndexRow[] = [];
    for (const [from, to] of moved) {
      const row = await this.store.getRow(from);
      const ref = decodeMessageId(to);
      if (!(row && ref)) continue;
      rows.push({
        ...row,
        messageId: to,
        folder: target,
        uidValidity: ref.uidValidity,
        uid: ref.uid,
      });
      if (!row.objectId) renames.push({ from: row.messageId, to });
    }
    await this.store.upsertIndexRows(rows);
    await this.store.renameMessageKeys(renames);
    await this.store.deleteRows([...moved.keys()]);
  }

  async append(
    folder: string,
    raw: Buffer,
    flags: string[],
    headerMessageId?: string,
  ): Promise<string | null> {
    const result = await this.source.use((client) =>
      client.append(folder, raw, flags),
    );
    if (!result) return null;
    if (result.uid && result.uidValidity) {
      return encodeMessageId({
        folder,
        uidValidity: Number(result.uidValidity),
        uid: result.uid,
      });
    }
    if (!headerMessageId) return null;
    // The message is stored; failing to find it only leaves its id unknown.
    return this.findByHeaderMessageId(folder, headerMessageId).catch(
      (error) => {
        this.logger.warn("Could not find a stored message", {
          error: errorCode(error),
          folder: folderLogId(folder),
        });
        this.logger.trace("Could not find a stored message", { error });
        return null;
      },
    );
  }

  async findByHeaderMessageId(
    folder: string,
    headerMessageId: string,
  ): Promise<string | null> {
    return this.source.use(async (client) => {
      const lock = await getLock(client, folder);
      if (!lock) return null;
      try {
        const uids = await searchFolder(client, {
          header: { "message-id": headerMessageId },
          deleted: false,
        });
        const uid = uids.at(-1);
        if (uid === undefined) return null;
        return encodeMessageId({
          folder,
          uidValidity: Number(client.mailbox ? client.mailbox.uidValidity : 0),
          uid,
        });
      } finally {
        lock.release();
      }
    });
  }

  async deleteForever(ids: string[]) {
    await this.eachFolder(ids, async (client, uids) => {
      await client.messageFlagsAdd(uids, ["\\Deleted"], { uid: true });
      if (client.capabilities.has("UIDPLUS"))
        await client.messageDelete(uids, { uid: true });
    });
    await this.store.deleteRows(ids);
  }

  async getSource(id: string): Promise<Buffer> {
    const ref = decodeMessageId(id);
    if (!ref) throw new ImapMessageNotFoundError();
    return this.source.use(async (client) => {
      const lock = await getLock(client, ref.folder);
      if (!lock) throw new ImapMessageNotFoundError();
      try {
        if (
          Number(client.mailbox ? client.mailbox.uidValidity : 0) !==
          ref.uidValidity
        ) {
          throw new ImapMessageNotFoundError();
        }
        const message = await client.fetchOne(
          String(ref.uid),
          { source: true },
          { uid: true },
        );
        const source = message ? message.source : undefined;
        if (!source) {
          throwIfConnectionLost(client);
          throw new ImapMessageNotFoundError();
        }
        return source;
      } finally {
        lock.release();
      }
    });
  }

  /** One MIME part, decoded and streamed; the whole message is never held. */
  async streamPart(
    id: string,
    part: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const ref = decodeMessageId(id);
    if (!ref) throw new ImapMessageNotFoundError();
    const source = this.source;
    const logger = this.logger;
    let release: (() => void) | undefined;
    const ready = new Promise<Readable>((resolve, reject) => {
      // The connection stays checked out until the stream ends.
      source
        .use(
          (client) =>
            new Promise<void>((done) => {
              const finish = () => done();
              release = finish;
              (async () => {
                const lock = await getLock(client, ref.folder);
                if (!lock) throw new ImapMessageNotFoundError();
                const originalFinish = finish;
                release = () => {
                  lock.release();
                  originalFinish();
                };
                if (
                  Number(client.mailbox ? client.mailbox.uidValidity : 0) !==
                  ref.uidValidity
                ) {
                  throw new ImapMessageNotFoundError();
                }
                const download = await client.download(String(ref.uid), part, {
                  uid: true,
                });
                if (!download?.content) throw new ImapMessageNotFoundError();
                resolve(download.content);
              })().catch((error) => {
                release?.();
                reject(error);
              });
            }),
        )
        .catch(reject);
    });
    const node = await ready;
    signal?.addEventListener("abort", () => node.destroy());
    node.on("close", () => release?.());
    node.on("error", (error) => {
      logger.warn("Attachment stream failed", {
        error: errorCode(error),
        folder: folderLogId(ref.folder),
      });
      logger.trace("Attachment stream failed", { error });
    });
    return Readable.toWeb(node) as ReadableStream<Uint8Array>;
  }

  private async eachFolder(
    ids: string[],
    fn: (client: ImapFlow, uids: string) => Promise<void>,
  ) {
    for (const [folder, refs] of groupByFolder(ids)) {
      await this.source.use(async (client) => {
        const lock = await getLock(client, folder);
        if (!lock) return;
        try {
          const validity = Number(
            client.mailbox ? client.mailbox.uidValidity : 0,
          );
          const uids = refs
            .filter((r) => r.uidValidity === validity)
            .map((r) => r.uid);
          if (uids.length > 0) await fn(client, uids.join(","));
        } finally {
          lock.release();
        }
      });
    }
  }
}

export function labelKey(row: Pick<IndexRow, "objectId" | "messageId">) {
  return row.objectId ?? row.messageId;
}

export function systemLabelIds(
  role: FolderRole | null,
  flags: Set<string>,
): string[] {
  const labels: string[] = [];
  if (role === "inbox") labels.push(GmailLabel.INBOX);
  if (role === "sent") labels.push(GmailLabel.SENT);
  if (role === "drafts" || flags.has("\\Draft")) labels.push(GmailLabel.DRAFT);
  if (role === "trash") labels.push(GmailLabel.TRASH);
  if (role === "junk") labels.push(GmailLabel.SPAM);
  if (!flags.has("\\Seen")) labels.push(GmailLabel.UNREAD);
  if (flags.has("\\Flagged")) labels.push(GmailLabel.STARRED);
  return labels;
}

function groupByFolder(ids: string[]) {
  const byFolder = new Map<string, ImapMessageRef[]>();
  for (const id of ids) {
    const ref = decodeMessageId(id);
    if (ref)
      byFolder.set(ref.folder, [...(byFolder.get(ref.folder) ?? []), ref]);
  }
  return byFolder;
}

/**
 * Opens the folder and holds it, or null when it does not exist. Throws when
 * no folder is open afterwards, which is a lost connection.
 */
export async function getLock(client: ImapFlow, folder: string) {
  let lock: MailboxLockObject | null = null;
  try {
    lock = await client.getMailboxLock(folder);
    // A connection that kept the folder open does not learn that the server
    // gave it a new UIDVALIDITY, so ask and reselect when it changed. A
    // refused STATUS only means that check is skipped.
    const status = await client.status(folder, { uidValidity: true });
    const selected = client.mailbox;
    if (
      status &&
      selected &&
      String(status.uidValidity) !== String(selected.uidValidity)
    ) {
      const held = lock;
      lock = null;
      held.release();
      await client.mailboxClose();
      lock = await client.getMailboxLock(folder);
    }
    if (!client.mailbox) {
      throw new ImapConnectionError("server_not_reached", "imap");
    }
    return lock;
  } catch (error) {
    lock?.release();
    if (
      (error as { serverResponseCode?: string }).serverResponseCode ===
      "NONEXISTENT"
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * UID SEARCH in the open folder. imapflow answers a refused search with false
 * instead of a list, which must never read as "nothing matched".
 */
export async function searchFolder(
  client: ImapFlow,
  query: SearchObject,
): Promise<number[]> {
  const found = await client.search(query, { uid: true });
  if (Array.isArray(found)) return found;
  throwIfConnectionLost(client);
  throw new ImapReadRefusedError();
}

/**
 * A message FETCH gave without its body would be skipped, and the sync would
 * move past it for good. Looks again: one removed meanwhile is gone; one still
 * there is a refused read, or is read from its headers when accepted. Returns
 * the UIDs read from their headers; one without headers either stays without
 * a source, so it is neither stored nor handed on.
 */
async function completeBodies(
  client: ImapFlow,
  messages: FetchMessageObject[],
  acceptHeadersOnly = false,
): Promise<Set<number>> {
  const filled = new Set<number>();
  const missing = messages.filter((m) => !m.source).map((m) => m.uid);
  if (missing.length === 0) return filled;
  const present = await searchFolder(client, { uid: missing.join(",") });
  if (present.length === 0) return filled;
  if (!acceptHeadersOnly) throw new ImapBodyMissingError();
  const headers = new Map<number, Buffer>();
  for await (const message of client.fetch(
    present.join(","),
    { uid: true, headers: true },
    { uid: true },
  )) {
    if (message.headers) headers.set(message.uid, message.headers);
  }
  throwIfConnectionLost(client);
  for (const message of messages) {
    const found = headers.get(message.uid);
    if (message.source || !found?.length) continue;
    message.source = found;
    filled.add(message.uid);
  }
  return filled;
}

export function throwIfConnectionLost(client: ImapFlow) {
  if (!client.usable) {
    throw new ImapConnectionError("server_not_reached", "imap");
  }
}

function encodeCursor(cursor: { folder: string; uid: number }) {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(token: string): { folder: string; uid: number } | null {
  try {
    const value = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    return typeof value.folder === "string" && typeof value.uid === "number"
      ? value
      : null;
  } catch {
    return null;
  }
}
