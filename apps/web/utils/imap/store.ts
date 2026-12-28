import type { ThreadHeaders } from "@/utils/imap/threading";

export type IndexRow = {
  messageId: string;
  folder: string;
  uidValidity: number;
  uid: number;
  objectId?: string | null;
  headerMessageId?: string | null;
  inReplyTo?: string | null;
  referencesText?: string | null;
  threadId: string;
  subject: string;
  fromText: string;
  toText: string;
  internalDate: Date;
  hasAttachment: boolean;
  /** Stored from its headers alone: the server kept leaving out the body. */
  bodyMissing?: boolean;
};

export type StoredLabel = {
  id: string;
  name: string;
  color: { backgroundColor: string; textColor: string } | null;
};

export type FolderSyncState = {
  uidValidity: number;
  uidNext: number;
  highestModseq?: string;
  /** How many messages the folder held at the last run, to see removals. */
  messages?: number;
  /** UIDs known in the folder at the last run, to see removals. */
  knownUids?: number[];
  /** Runs in a row that stopped here on a message the server gave no body for. */
  bodyMissingTries?: number;
};

export type SyncState = { folders: Record<string, FolderSyncState> };

export type IndexSearch = {
  text?: string;
  from?: string;
  after?: Date;
  before?: Date;
  folder?: string;
  limit: number;
};

/**
 * Everything the IMAP provider keeps in our own database. The Prisma store is
 * the real one; tests also run against an in-memory copy of the same contract.
 */
export type ImapStore = {
  findKnownByHeaderIds(
    ids: string[],
  ): Promise<Array<ThreadHeaders & { threadId: string }>>;
  upsertIndexRows(rows: IndexRow[]): Promise<void>;
  /** Moves rows of other threads into this one when a new message links them. */
  mergeThreads(from: string[], into: string): Promise<void>;
  getRow(messageId: string): Promise<IndexRow | null>;
  getRowsByThread(threadId: string): Promise<IndexRow[]>;
  getRowsByHeaderMessageId(headerMessageId: string): Promise<IndexRow[]>;
  deleteRows(messageIds: string[]): Promise<void>;
  deleteFolderRows(folder: string, exceptUidValidity?: number): Promise<void>;
  searchIndex(search: IndexSearch): Promise<IndexRow[]>;

  listLabels(): Promise<StoredLabel[]>;
  createLabel(name: string, color?: StoredLabel["color"]): Promise<StoredLabel>;
  updateLabel(
    id: string,
    update: { name?: string; color?: StoredLabel["color"] },
  ): Promise<void>;
  deleteLabel(id: string): Promise<void>;
  addMessageLabels(messageKeys: string[], labelId: string): Promise<void>;
  removeMessageLabels(messageKeys: string[], labelId: string): Promise<void>;
  getMessageLabelIds(messageKeys: string[]): Promise<Map<string, string[]>>;
  getMessageKeysWithLabel(labelId: string): Promise<string[]>;
  /** A label follows the message when it moves and gets a new id. */
  renameMessageKeys(pairs: Array<{ from: string; to: string }>): Promise<void>;

  /** New mail waits for the rules until `finishRules` says it ran. */
  markRulesPending(messageIds: string[]): Promise<void>;
  listRulesPending(
    limit: number,
  ): Promise<Array<{ messageId: string; tries: number }>>;
  /** `ran`: done. Otherwise one more failed try; after `maxTries` the message is given up. Returns true when given up. */
  finishRules(
    messageId: string,
    outcome: "ran" | "failed",
    maxTries: number,
  ): Promise<boolean>;

  getSyncState(): Promise<SyncState | null>;
  setSyncState(state: SyncState): Promise<void>;
};
