import type { MailClient } from "@inboxzero/mail-core/engine";

// The desktop engine answers at most 100 messages a page.
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
// A lookup that never answers is let go, so its handle is released.
const LOOKUP_CAP_MS = 10_000;

/** Where the messages of a conversation sat when Delete was pressed. */
export type Placement = {
  /** Received messages that sat in the inbox. */
  inboxMessageIds: string[];
  /** Messages outside the inbox, by the folder they sat in. */
  folders: Array<{ folderId: string; messageIds: string[] }>;
  /** Received messages outside the inbox of which no folder is known. */
  unplacedCount: number;
  /** Received messages already shown in Trash when their page was read. */
  unknownMessageIds: string[];
};

type Page = {
  messages: Array<{
    key: { messageId: string };
    metadata: { roles: string[]; folderId: string | null };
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
    if (isPromise(first)) {
      return first.then(readRest).catch(() => null);
    }
    if (first && !first.nextPage) return toPlacement(first.messages, 0);
    return readRest(first).catch(() => null);
  } catch {
    return null;
  }

  async function readRest(first: Page | null): Promise<Placement | null> {
    let firstPageSize = 0;
    const messages: Page["messages"] = [];
    let page = first;
    for (let count = 0; count < MAX_PAGES; count++) {
      if (!page) return null;
      // Pages after the first are read once Delete is queued.
      if (count === 0) firstPageSize = page.messages.length;
      messages.push(...page.messages);
      if (!page.nextPage) return toPlacement(messages, firstPageSize);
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

function toPlacement(
  messages: Page["messages"],
  firstPageSize: number,
): Placement | null {
  // Once the delete is queued the store shows the mails as deleted, which says
  // nothing of where they were. An empty answer says nothing either.
  if (!messages.length) return null;
  if (
    messages
      .slice(0, firstPageSize || messages.length)
      .some(({ metadata }) => metadata.roles.includes("trash"))
  ) {
    return null;
  }
  const inboxMessageIds: string[] = [];
  const folders = new Map<string, string[]>();
  let unplacedCount = 0;
  const unknownMessageIds: string[] = [];
  for (const [index, { key, metadata }] of messages.entries()) {
    const { roles, folderId } = metadata;
    const own = roles.includes("sent") || roles.includes("draft");
    if (roles.includes("trash")) {
      // Read after Delete: the folder it sat in is not known for this mail.
      if (index >= firstPageSize && !own) {
        unplacedCount++;
        unknownMessageIds.push(key.messageId);
      }
      continue;
    }
    if (roles.includes("inbox") && !own) inboxMessageIds.push(key.messageId);
    else if (folderId) {
      folders.set(folderId, [...(folders.get(folderId) ?? []), key.messageId]);
    } else if (!own) unplacedCount++;
  }
  return {
    inboxMessageIds,
    folders: [...folders].map(([folderId, messageIds]) => ({
      folderId,
      messageIds,
    })),
    unplacedCount,
    unknownMessageIds,
  };
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}
