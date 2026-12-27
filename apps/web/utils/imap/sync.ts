import type { Logger } from "@/utils/logger";
import { encodeMessageId } from "@/utils/imap/ids";
import type { ImapMailbox } from "@/utils/imap/mailbox";
import type { ClientSource } from "@/utils/imap/client-source";
import { ImapConnectionError } from "@/utils/imap/errors";
import type { FolderSyncState, ImapStore, SyncState } from "@/utils/imap/store";

/** One run at a time per mailbox: whoever holds the lease reads, the rest stand back. */
export type SyncLease = {
  acquire(): Promise<"acquired" | "busy" | "paused">;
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
    }
  | { status: "busy" }
  | { status: "paused" };

const NEW_MAIL_FOLDERS = ["inbox", "sent"] as const;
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
  logger,
}: {
  source: ClientSource;
  mailbox: ImapMailbox;
  store: ImapStore;
  lease: SyncLease;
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
    };

    const folders = await mailbox.listFolders(true);
    for (const role of NEW_MAIL_FOLDERS) {
      const folder = folders.find((f) => f.role === role)?.path;
      if (!folder) continue;
      const next = await syncFolder({
        source,
        mailbox,
        store,
        folder,
        previous: previous?.folders[folder],
        result,
        reportNew: role === "inbox" || role === "sent",
        logger,
      });
      state.folders[folder] = next;
    }
    await store.setSyncState(state);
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
  logger: Logger;
}): Promise<FolderSyncState> {
  const current = await source.use(async (client) => {
    const status = await client.status(folder, {
      uidValidity: true,
      uidNext: true,
      messages: true,
      highestModseq: true,
    });
    if (!status) throw new Error("The mail server did not report the folder");
    return {
      uidValidity: Number(status.uidValidity),
      uidNext: Number(status.uidNext),
      messages: Number(status.messages ?? 0),
      highestModseq: status.highestModseq
        ? String(status.highestModseq)
        : undefined,
    };
  });

  if (!previous) {
    // First run: remember where the mailbox stands.
    return current;
  }

  if (previous.uidValidity !== current.uidValidity) {
    // The old UIDs mean nothing now. Forget what we stored, read the newest
    // messages again, and never match old ids to new messages.
    logger.info("Folder was renumbered by the server; reading it again");
    await store.deleteFolderRows(folder, current.uidValidity);
    const first = Math.max(1, current.uidNext - REREAD_LIMIT);
    await mailbox.readMessages(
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
    const uids = await newUids(source, folder, previous.uidNext);
    const ids = uids.map((uid) =>
      encodeMessageId({ folder, uidValidity: current.uidValidity, uid }),
    );
    const read = await mailbox.readMessages(ids, "full");
    if (reportNew) result.newMessageIds.push(...read.map((m) => m.id));
  }

  if (
    current.highestModseq &&
    previous.highestModseq &&
    current.highestModseq !== previous.highestModseq
  ) {
    const changed = await changedSince(source, folder, previous.highestModseq);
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
      ...(await dropRemoved({
        source,
        store,
        folder,
        uidValidity: current.uidValidity,
      })),
    );
  }
  return current;
}

async function newUids(source: ClientSource, folder: string, fromUid: number) {
  return source
    .use(async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        return (
          (await client.search({ uid: `${fromUid}:*` }, { uid: true })) || []
        );
      } finally {
        lock.release();
      }
    })
    .then((uids) => uids.filter((uid) => uid >= fromUid));
}

async function changedSince(
  source: ClientSource,
  folder: string,
  modseq: string,
) {
  return source.use(async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const uids: number[] = [];
      for await (const message of client.fetch(
        "1:*",
        { uid: true, flags: true },
        { uid: true, changedSince: BigInt(modseq) },
      )) {
        uids.push(message.uid);
      }
      return uids;
    } finally {
      lock.release();
    }
  });
}

async function dropRemoved({
  source,
  store,
  folder,
  uidValidity,
}: {
  source: ClientSource;
  store: ImapStore;
  folder: string;
  uidValidity: number;
}) {
  const onServer = new Set(
    await source.use(async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        return (await client.search({ all: true }, { uid: true })) || [];
      } finally {
        lock.release();
      }
    }),
  );
  const rows = await store.searchIndex({ folder, limit: 100_000 });
  const gone = rows
    .filter((row) => row.uidValidity === uidValidity && !onServer.has(row.uid))
    .map((row) => row.messageId);
  if (gone.length > 0) await store.deleteRows(gone);
  return gone;
}

function range(from: number, to: number) {
  const out: number[] = [];
  for (let uid = from; uid < to; uid += 1) out.push(uid);
  return out;
}
