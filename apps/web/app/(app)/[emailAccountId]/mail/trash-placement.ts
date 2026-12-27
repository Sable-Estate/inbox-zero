import type { MailClient } from "@inboxzero/mail-core/engine";

const PAGE_SIZE = 200;
const MAX_PAGES = 50;
// A lookup that never answers is let go, so its handle is released.
const LOOKUP_CAP_MS = 10_000;

/** Where the messages of a conversation sat when Delete was pressed. */
export type Placement = {
  /** Received messages that sat in the inbox. */
  inboxMessageIds: string[];
  /** Received messages of any other folder, by that folder. */
  folders: Array<{ folderId: string; messageIds: string[] }>;
  /** Received messages outside the inbox of which no folder is known. */
  unplacedCount: number;
};

type Page = {
  messages: Array<{
    key: { messageId: string };
    metadata: { roles: string[]; folderId: string | null };
    pendingOperationIds?: string[];
  }>;
  nextPage: string | null;
};

type Target = { emailAccountId: string; threadId: string };

/**
 * Reads what is in the store at once. When it holds only part of the answer
 * the rest is read beside, so the caller can go on; null means unknown.
 */
export function lookUpPlacement(
  client: MailClient,
  target: Target,
): Placement | null | Promise<Placement | null> {
  try {
    const first = readPage(client, target, null);
    if (isPromise(first)) return first.then((page) => readRest(page));
    if (first && !first.nextPage) return toPlacement(first.messages);
    return readRest(first);
  } catch {
    return null;
  }

  async function readRest(first: Page | null): Promise<Placement | null> {
    const messages: Page["messages"] = [];
    let page = first;
    for (let count = 0; count < MAX_PAGES; count++) {
      if (!page) return null;
      messages.push(...page.messages);
      if (!page.nextPage) return toPlacement(messages);
      page = await readPage(client, target, page.nextPage);
    }
    return null;
  }
}

/** Waits for a lookup, but no longer than the given time; null when it is late. */
export function settlePlacement(
  placement: Placement | null | Promise<Placement | null> | undefined,
  waitMs: number,
): Promise<Placement | null> {
  if (!placement || !isPromise(placement)) {
    return Promise.resolve(placement ?? null);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), waitMs);
    placement.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function readPage(
  client: MailClient,
  target: Target,
  after: string | null,
): Page | null | Promise<Page | null> {
  const handle = client.observeConversation(
    { accountId: target.emailAccountId, conversationId: target.threadId },
    { after, pageSize: PAGE_SIZE },
  );
  const read = (): Page | null => {
    const snapshot = handle.getSnapshot();
    handle.close();
    if (snapshot.status !== "ready" || !snapshot.data) return null;
    return snapshot.data as unknown as Page;
  };
  if (handle.getSnapshot().status !== "loading") return read();
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve(read());
    };
    const timer = setTimeout(finish, LOOKUP_CAP_MS);
    unsubscribe = handle.subscribe(() => {
      if (handle.getSnapshot().status !== "loading") finish();
    });
  });
}

function toPlacement(messages: Page["messages"]): Placement | null {
  // Once the delete is queued the store shows the mails as deleted, which says
  // nothing of where they were.
  const sawDelete = messages.some(
    ({ metadata, pendingOperationIds }) =>
      metadata.roles.includes("trash") && pendingOperationIds?.length,
  );
  if (sawDelete) return null;
  const inboxMessageIds: string[] = [];
  const folders = new Map<string, string[]>();
  let unplacedCount = 0;
  for (const { key, metadata } of messages) {
    const { roles, folderId } = metadata;
    if (roles.includes("sent") || roles.includes("draft")) continue;
    if (roles.includes("inbox")) inboxMessageIds.push(key.messageId);
    else if (roles.includes("trash")) continue;
    else if (folderId) {
      folders.set(folderId, [...(folders.get(folderId) ?? []), key.messageId]);
    } else unplacedCount++;
  }
  return {
    inboxMessageIds,
    folders: [...folders].map(([folderId, messageIds]) => ({
      folderId,
      messageIds,
    })),
    unplacedCount,
  };
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}
