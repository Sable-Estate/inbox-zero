import type { Prisma } from "@/generated/prisma/client";
import type { EngineMailItem } from "@/generated/prisma/client";
import { LocalMailSyncPausedError } from "@/utils/email/local-mail-sync-budget";
import type { RunClock } from "@/utils/engine/run-clock";
import type { EngineItem, MailEngineSource } from "@/utils/engine/types";

export const DUE = { none: 0, again: 1, catchup: 2, changed: 3 } as const;

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
// Mail that arrives before the first catch-up page has its change cursor is
// still inside the list.
export const BEFORE_MARGIN_MS = 30 * 24 * HOUR_MS;

// After the 1st to 4th failed read of one message; the 5th gives up.
export const RETRY_WAITS_MS = [2, 10, 30, 120].map((m) => m * MINUTE_MS);
export const GIVE_UP_TRIES = RETRY_WAITS_MS.length + 1;

// Only this message is at fault (not its mailbox, the budget or the network).
export class MessageError extends Error {}

export type Priority = "current" | "backfill";

export type ReaderState = {
  after: Date;
  before: Date;
  changeCursor: string | null;
  catchupCursor: string | null;
  catchupDone: boolean;
  checkCursor: string | null;
  checkNumber: number;
  checkNextAt: Date | null;
  bccCursor: string | null;
  bccDone: boolean;
  bccOn: boolean;
  bulkCursor: string | null;
  bulkDone: boolean;
  bulkSince: Date | null;
  ownAddresses: string | null;
};

export type MappedMail = {
  mark: string;
  files: number;
  items: EngineItem[];
};

export type DueChange = {
  ids: string[];
  due: number;
  // Also for rows that exist: the message is read again, from its first try.
  force?: boolean;
  // Only rows sent before the bulk mark was taken along and doing nothing: no
  // row is made, none is taken from work it has.
  idleOnly?: boolean;
};

export type Commit = {
  ensure?: string[];
  reader?: Prisma.EngineMailReaderUpdateManyMutationInput;
  due?: DueChange[];
  sent?: { id: string; version: number; mark: string; files: number }[];
  // Saved only while the row still has the mark and due it was read with.
  unchanged?: { id: string; mark: string | null; due: number }[];
  removed?: string[];
  items?: EngineItem[];
  failed?: {
    id: string;
    tries: number;
    nextTryAt: Date | null;
    due: number | null;
  }[];
  seen?: { ids: string[]; number: number };
  // The check ended: sent rows it did not name are looked at again, but only
  // those read before the check began; newer ones may be above its cursor.
  checkEnded?: { number: number; startedAt: number };
  allSentAgain?: boolean;
  // Queued for the engine, with the reader's note of it.
  ownAddresses?: string[];
};

// One message read alone: it is gone, it failed on its own, or it is here.
export type MailRead<M> =
  | { id: string; gone: true; failed?: undefined; message?: undefined }
  | {
      id: string;
      gone: false;
      // `network`: no answer came at all (reset, name not found, fetch failed).
      failed: { status?: number; network?: true; error: unknown };
      message?: undefined;
    }
  | { id: string; gone: false; failed?: undefined; message: M };

// What a source of mail adds to the shared pass: how its lists go, how a
// message is read alone and what it means.
export type MailAdapter<M> = {
  source: MailEngineSource;
  // No list is asked while 20 batches wait to be sent.
  waitsForOutbox?: boolean;
  read(rows: EngineMailItem[], priority: Priority): Promise<MailRead<M>[]>;
  // `stored`: the mark the row holds, for a message that cannot tell more.
  mark(message: M, stored?: string | null): string;
  sentAt(message: M): number;
  keptOut(message: M): boolean | Promise<boolean>;
  map(message: M, version: number, stored?: string | null): MappedMail;
  changes(): Promise<void>;
  catchUpPage(): Promise<void>;
  // One page of the list of sent mail, to read it once more with its Bcc.
  sentPage?(): Promise<void>;
  // One page of the list of mail in the window, to read stored mail once more
  // for the bulk mark. false: nothing was done, it is tried again at the next run.
  bulkPage?(): Promise<undefined | false>;
  // The mailbox's other own addresses; null when they could not be looked up.
  ownAddresses?(): Promise<string[] | null>;
  // After catch-up and the due rows: more work of its own, or false.
  more?(): Promise<boolean>;
};

// What an adapter may use of the pass that runs it.
export type PassTools = {
  connectionId: string;
  emailAccountId: string;
  clock: RunClock;
  state: ReaderState;
  // The engine takes the Bcc of mail the person sent.
  bcc: boolean;
  // The engine takes the bulk mark and the own addresses (decided as the Bcc).
  bulk: boolean;
  commit(change: Commit): Promise<void>;
  keepLease(): Promise<void>;
  versionNow(): number;
  // A page of whole messages: decided like rows read alone, saved with the cursor.
  applyMessages<M>(
    adapter: MailAdapter<M>,
    messages: { id: string; message: M; modifiedAt?: number }[],
    save: Commit,
  ): Promise<void>;
};

// After this many network errors in a row the rest of the call is left for the
// next run, so a network that hangs cannot use up the whole run.
export const MAX_NETWORK_STREAK = 3;

// No answer from the provider at all: no status (the Graph client reports -1),
// and not the budget's own pause. It is held against the message only once
// another message was read after it.
export function isNetworkError(error: unknown, status: number | undefined) {
  return (
    !(error instanceof LocalMailSyncPausedError) &&
    (status === undefined || status < 0)
  );
}
