import type { Logger } from "@/utils/logger";
import type { ImapFlow } from "imapflow";
import { encodeMessageId } from "@/utils/imap/ids";
import {
  getLock,
  type ImapMailbox,
  type ReadFormat,
  searchFolder,
  throwIfConnectionLost,
} from "@/utils/imap/mailbox";
import type { ClientSource } from "@/utils/imap/client-source";
import {
  errorCode,
  folderLogId,
  ImapBodyMissingError,
  ImapConnectionError,
  ImapReadRefusedError,
  isImapReadRefusal,
} from "@/utils/imap/errors";
import type { FolderSyncState, ImapStore, SyncState } from "@/utils/imap/store";

/** One run at a time per mailbox: whoever holds the lease reads, the rest stand back. */
export type SyncLease = {
  acquire(): Promise<"acquired" | "busy" | "paused">;
  /** Pushes the end of the lease out; false when another run has taken it. */
  renew(): Promise<boolean>;
  release(): Promise<void>;
  pause(until: Date): Promise<void>;
};

export type SyncResult =
  | {
      status: "synced";
      /** Messages that arrived since the last run, in the folders rules run on. */
      newMessageIds: string[];
      /** Messages whose flags changed (servers with CONDSTORE only). */
      changedMessageIds: string[];
      removedMessageIds: string[];
      foldersReset: string[];
      /** Folders the server refused to read; they stay where they were. */
      failedFolders: string[];
    }
  | { status: "busy" }
  | { status: "paused" };

const NEW_MAIL_FOLDERS = ["inbox", "sent"] as const;
const BATCH = 50;
export const MAX_RULE_TRIES = 3;
/** Runs a folder waits for a body the server keeps leaving out, like a bad message for the rules. */
const MAX_BODY_TRIES = MAX_RULE_TRIES;
/** After UIDVALIDITY changes, this many of the newest messages are read again. */
const REREAD_LIMIT = 200;

/**
 * Reads what changed in a mailbox since the last run: new mail in the inbox
 * and Sent, flag changes (CONDSTORE where the server has it) and removals.
 * The first run only records where the mailbox stands, so mail that was
 * already there does not run through the rules.
 */
export async function syncImapMailbox({
  source,
  mailbox,
  store,
  lease,
  processWaiting,
  logger,
}: {
  source: ClientSource;
  mailbox: ImapMailbox;
  store: ImapStore;
  lease: SyncLease;
  /**
   * Runs the rules on the mail the store holds as waiting. Called first (what
   * an earlier run left) and after each batch; it calls `keepLease` between
   * messages and stops when that says false.
   */
  processWaiting?: (keepLease: () => Promise<boolean>) => Promise<void>;
  logger: Logger;
}): Promise<SyncResult> {
  const claimed = await lease.acquire();
  if (claimed !== "acquired") return { status: claimed };

  try {
    const previous = await store.getSyncState();
    const state: SyncState = { folders: { ...(previous?.folders ?? {}) } };
    const result = {
      status: "synced" as const,
      newMessageIds: [] as string[],
      changedMessageIds: [] as string[],
      removedMessageIds: [] as string[],
      foldersReset: [] as string[],
      failedFolders: [] as string[],
    };

    const keepLease = () => lease.renew();
    // An error of the rules ends the run whatever it looks like.
    let rulesError: unknown;
    const afterBatch = async () => {
      await store.setSyncState(state);
      if (!processWaiting) return;
      try {
        await processWaiting(keepLease);
      } catch (error) {
        rulesError = error;
        throw error;
      }
    };
    if (processWaiting) await processWaiting(keepLease);

    const folders = await mailbox.listFolders(true);
    for (const role of NEW_MAIL_FOLDERS) {
      const folder = folders.find((f) => f.role === role)?.path;
      if (!folder) continue;
      if (!(await keepLease())) return { status: "busy" };
      let next: FolderSyncState | null;
      try {
        next = await syncFolder({
          source,
          mailbox,
          store,
          folder,
          previous: previous?.folders[folder],
          result,
          // Mail the person sent is read and indexed, but is no new mail.
          reportNew: role === "inbox",
          keepLease,
          saveProgress: async (progress) => {
            state.folders[folder] = progress;
            await afterBatch();
          },
          logger,
        });
      } catch (error) {
        if (error === rulesError || !isImapReadRefusal(error)) throw error;
        // This folder stays at its last saved batch; the next run reads on.
        logger.warn("The mail server refused to read a folder", {
          error: errorCode(error),
          folder: folderLogId(folder),
        });
        logger.trace("The mail server refused to read a folder", {
          folder,
          error,
        });
        result.failedFolders.push(folder);
        continue;
      }
      if (!next) return { status: "busy" };
      state.folders[folder] = next;
      await store.setSyncState(state);
    }
    return result;
  } catch (error) {
    if (error instanceof ImapConnectionError && error.kind === "throttled") {
      await lease.pause(new Date(Date.now() + 15 * 60_000));
      return { status: "paused" };
    }
    throw error;
  } finally {
    await lease.release();
  }
}

async function syncFolder({
  source,
  mailbox,
  store,
  folder,
  previous,
  result,
  reportNew,
  keepLease,
  saveProgress,
  logger,
}: {
  source: ClientSource;
  mailbox: ImapMailbox;
  store: ImapStore;
  folder: string;
  previous: FolderSyncState | undefined;
  result: {
    newMessageIds: string[];
    changedMessageIds: string[];
    removedMessageIds: string[];
    foldersReset: string[];
  };
  reportNew: boolean;
  keepLease: () => Promise<boolean>;
  saveProgress: (progress: FolderSyncState) => Promise<void>;
  logger: Logger;
}): Promise<FolderSyncState | null> {
  const current = await source.use(async (client) => {
    const status = await client.status(folder, {
      uidValidity: true,
      uidNext: true,
      messages: true,
      highestModseq: true,
    });
    if (!status) {
      throwIfConnectionLost(client);
      throw new ImapReadRefusedError();
    }
    return {
      uidValidity: countOf(status.uidValidity),
      uidNext: countOf(status.uidNext),
      messages: countOf(status.messages),
      highestModseq: status.highestModseq
        ? String(status.highestModseq)
        : undefined,
    };
  });

  if (!previous) {
    // First run: remember where the mailbox stands.
    return current;
  }

  let position: FolderSyncState = previous;
  const readStrict = async (ids: string[], format: ReadFormat) => {
    try {
      return await mailbox.readMessages(ids, format, { strict: true });
    } catch (error) {
      if (!(error instanceof ImapBodyMissingError)) throw error;
      const tries = (position.bodyMissingTries ?? 0) + 1;
      if (tries < MAX_BODY_TRIES) {
        // The position stays; the next run asks for the body again.
        await saveProgress({ ...position, bodyMissingTries: tries });
        throw error;
      }
      logger.warn("Storing messages the server gives no body for", {
        tries,
        folder: folderLogId(folder),
      });
      return mailbox.readMessages(ids, format, {
        strict: true,
        acceptHeadersOnly: true,
      });
    }
  };

  if (previous.uidValidity !== current.uidValidity) {
    // The old UIDs mean nothing now. Forget what we stored, read the newest
    // messages again, and never match old ids to new messages.
    logger.info("Folder was renumbered by the server; reading it again");
    await store.deleteFolderRows(folder, current.uidValidity);
    const first = Math.max(1, current.uidNext - REREAD_LIMIT);
    await readStrict(
      range(first, current.uidNext).map((uid) =>
        encodeMessageId({ folder, uidValidity: current.uidValidity, uid }),
      ),
      "metadata",
    );
    result.foldersReset.push(folder);
    return current;
  }

  const newCount = Math.max(0, current.uidNext - previous.uidNext);
  if (newCount > 0) {
    const uids = await newUids(source, folder, previous.uidNext, current);
    let reached = previous.messages ?? 0;
    for (let at = 0; at < uids.length; at += BATCH) {
      if (!(await keepLease())) return null;
      const batch = uids.slice(at, at + BATCH);
      const read = await readStrict(
        batch.map((uid) =>
          encodeMessageId({ folder, uidValidity: current.uidValidity, uid }),
        ),
        "full",
      );
      const ids = read.map((m) => m.id);
      if (reportNew) {
        await store.markRulesPending(ids);
        result.newMessageIds.push(...ids);
      }
      reached += batch.length;
      const last = batch.at(-1) ?? previous.uidNext;
      position = {
        ...previous,
        uidNext: Math.max(previous.uidNext, last + 1),
        messages: reached,
        bodyMissingTries: undefined,
      };
      await saveProgress(position);
    }
  }

  if (
    current.highestModseq &&
    previous.highestModseq &&
    current.highestModseq !== previous.highestModseq
  ) {
    const changed = await changedSince(
      source,
      folder,
      current.uidValidity,
      previous.highestModseq,
    );
    const known = new Set(result.newMessageIds);
    result.changedMessageIds.push(
      ...changed
        .map((uid) =>
          encodeMessageId({ folder, uidValidity: current.uidValidity, uid }),
        )
        .filter((id) => !known.has(id)),
    );
  }

  // Fewer messages than the old count plus the new ones means some were removed.
  if (
    previous.messages !== undefined &&
    current.messages < previous.messages + newCount
  ) {
    result.removedMessageIds.push(
      ...(await dropRemoved({ source, store, folder, current })),
    );
  }
  return current;
}

/** UIDs of new, undeleted mail from `fromUid` on. */
async function newUids(
  source: ClientSource,
  folder: string,
  fromUid: number,
  current: { uidValidity: number; messages: number },
) {
  const range = `${fromUid}:*`;
  const uids = await inFolder(source, folder, current, async (client) => {
    const found = await searchFolder(client, { uid: range, deleted: false });
    // Servers answer n:* with the highest message even below n, so a folder
    // with mail never answers it with nothing, unless every message in the
    // range is marked \Deleted.
    if (found.length === 0 && current.messages > 0) {
      const all = await searchFolder(client, { uid: range });
      const deleted = await searchFolder(client, { uid: range, deleted: true });
      if (all.length === 0 || deleted.length < all.length) {
        throw new ImapReadRefusedError();
      }
    }
    return found;
  });
  return uids.filter((uid) => uid >= fromUid);
}

async function changedSince(
  source: ClientSource,
  folder: string,
  uidValidity: number,
  modseq: string,
) {
  return inFolder(source, folder, { uidValidity }, async (client) => {
    const uids: number[] = [];
    for await (const message of client.fetch(
      "1:*",
      { uid: true, flags: true },
      { uid: true, changedSince: BigInt(modseq) },
    )) {
      uids.push(message.uid);
    }
    throwIfConnectionLost(client);
    return uids;
  });
}

async function dropRemoved({
  source,
  store,
  folder,
  current,
}: {
  source: ClientSource;
  store: ImapStore;
  folder: string;
  current: { uidValidity: number; messages: number };
}) {
  const onServer = new Set(
    await inFolder(source, folder, current, async (client) => {
      const live = await searchFolder(client, { deleted: false });
      // STATUS counts messages marked \Deleted too: no live message is right
      // only when all of them are marked.
      if (live.length === 0 && current.messages > 0) {
        const deleted = await searchFolder(client, { deleted: true });
        if (deleted.length < current.messages) {
          throw new ImapReadRefusedError();
        }
      }
      return live;
    }),
  );
  const rows = await store.searchIndex({ folder, limit: 100_000 });
  const gone = rows
    .filter(
      (row) =>
        row.uidValidity === current.uidValidity && !onServer.has(row.uid),
    )
    .map((row) => row.messageId);
  if (gone.length > 0) await store.deleteRows(gone);
  return gone;
}

/** Runs `read` in the folder only when it is open at the UIDVALIDITY STATUS gave. */
async function inFolder<T>(
  source: ClientSource,
  folder: string,
  expected: { uidValidity: number },
  read: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  return source.use(async (client) => {
    const lock = await getLock(client, folder);
    if (!lock) throw new ImapReadRefusedError();
    try {
      if (
        Number(client.mailbox ? client.mailbox.uidValidity : 0) !==
        expected.uidValidity
      ) {
        throw new ImapReadRefusedError();
      }
      return await read(client);
    } finally {
      lock.release();
    }
  });
}

/** A STATUS number that must be there; anything else is no answer. */
function countOf(value: unknown) {
  const count =
    value === undefined || value === null ? Number.NaN : Number(value);
  if (!Number.isFinite(count)) throw new ImapReadRefusedError();
  return count;
}

function range(from: number, to: number) {
  const out: number[] = [];
  for (let uid = from; uid < to; uid += 1) out.push(uid);
  return out;
}
