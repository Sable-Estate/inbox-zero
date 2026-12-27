import type { ImapFlow } from "imapflow";
import type { Logger } from "@/utils/logger";
import {
  type ImapAccountSettings,
  openImapClient,
} from "@/utils/imap/connection";
import { ImapConnectionError } from "@/utils/imap/errors";
import type { ImapNetwork } from "@/utils/imap/network";

/** One mailbox may hold at most this many connections to its server. */
export const MAX_CONNECTIONS_PER_MAILBOX = 3;
const THROTTLE_BACKOFF_MS = 15 * 60_000;
const IDLE_CLOSE_MS = 20_000;

const openCounts = new Map<string, number>();
const slotWaiters = new Map<string, Array<() => void>>();
const throttledUntil = new Map<string, number>();

export function isMailboxThrottled(emailAccountId: string, now = Date.now()) {
  return (throttledUntil.get(emailAccountId) ?? 0) > now;
}

export function markMailboxThrottled(emailAccountId: string, until?: Date) {
  throttledUntil.set(
    emailAccountId,
    until ? until.getTime() : Date.now() + THROTTLE_BACKOFF_MS,
  );
}

export function clearMailboxThrottle(emailAccountId: string) {
  throttledUntil.delete(emailAccountId);
}

async function acquireSlot(emailAccountId: string) {
  while ((openCounts.get(emailAccountId) ?? 0) >= MAX_CONNECTIONS_PER_MAILBOX) {
    await new Promise<void>((resolve) => {
      const list = slotWaiters.get(emailAccountId) ?? [];
      list.push(resolve);
      slotWaiters.set(emailAccountId, list);
    });
  }
  openCounts.set(emailAccountId, (openCounts.get(emailAccountId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openCounts.set(emailAccountId, (openCounts.get(emailAccountId) ?? 1) - 1);
    slotWaiters.get(emailAccountId)?.shift()?.();
  };
}

export type ClientSource = {
  use<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

/**
 * Hands out one connection at a time for a mailbox, reopening it when the
 * server dropped it and closing it when idle. Every open counts against the
 * per-mailbox connection limit, and a server that asked to slow down is left
 * alone until the pause is over.
 */
export function createClientSource({
  emailAccountId,
  settings,
  network,
  logger,
  onThrottled,
  isDisconnected,
  onRefused,
}: {
  emailAccountId: string;
  settings: ImapAccountSettings;
  network?: ImapNetwork;
  logger: Logger;
  onThrottled?: (until: Date) => void;
  /** A disconnected mailbox is never signed in to with its stored password. */
  isDisconnected?: () => Promise<boolean>;
  /** Called when the server refused the password or has IMAP switched off. */
  onRefused?: () => Promise<void>;
}): ClientSource {
  let client: ImapFlow | null = null;
  let release: (() => void) | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const dispose = async () => {
    clearTimeout(idleTimer);
    const current = client;
    client = null;
    release?.();
    release = null;
    if (current) await current.logout().catch(() => current.close());
  };

  const ensure = async (): Promise<ImapFlow> => {
    if (client?.usable) return client;
    if (client) await dispose();
    if (await isDisconnected?.()) {
      throw new ImapConnectionError("password_refused", "imap");
    }
    if (isMailboxThrottled(emailAccountId)) {
      throw new ImapConnectionError("throttled", "imap");
    }
    const free = await acquireSlot(emailAccountId);
    try {
      const opened = await openImapClient(settings, { network });
      opened.on("close", () => {
        if (client === opened) {
          client = null;
          release?.();
          release = null;
        }
      });
      client = opened;
      release = free;
      return opened;
    } catch (error) {
      free();
      if (error instanceof ImapConnectionError && error.kind === "throttled") {
        markMailboxThrottled(emailAccountId);
        onThrottled?.(new Date(throttledUntil.get(emailAccountId) ?? 0));
        logger.warn("Mail server asked to slow down; pausing this mailbox");
      }
      if (
        error instanceof ImapConnectionError &&
        (error.kind === "password_refused" || error.kind === "imap_disabled")
      ) {
        await onRefused?.().catch((cause) =>
          logger.error("Could not disconnect the mailbox", { error: cause }),
        );
      }
      throw error;
    }
  };

  return {
    use(fn) {
      const run = chain.then(async () => {
        clearTimeout(idleTimer);
        try {
          return await fn(await ensure());
        } finally {
          idleTimer = setTimeout(() => {
            dispose().catch(() => {});
          }, IDLE_CLOSE_MS);
          idleTimer.unref?.();
        }
      });
      chain = run.catch(() => {});
      return run;
    },
    async close() {
      await chain;
      await dispose();
    },
  };
}
