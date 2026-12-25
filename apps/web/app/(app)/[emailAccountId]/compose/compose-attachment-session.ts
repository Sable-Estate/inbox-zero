import type { DraftAttachment } from "@/utils/email/types";
import {
  type ComposeAttachment,
  mergeDraftAttachments,
} from "./compose-attachments";
import {
  createConcurrencyLimiter,
  MAX_CONCURRENT_DRIVE_DOWNLOADS,
} from "./raven-drive-picker";

export type ComposeAttachmentSessionBridge = {
  getAttachments: () => ComposeAttachment[];
  updateAttachments: (next: ComposeAttachment[]) => void;
  ensureProviderDraft: () => Promise<string>;
  followDraftMessage: (messageId: string | null) => Promise<void>;
  setProviderDraftId: (draftId: string) => void;
  flushDraft: () => Promise<boolean>;
  setSavedToMailbox: () => void;
  onDriveUnavailable?: () => void;
};

export type ComposeAttachmentSession = {
  readonly key: string;
  disposed: boolean;
  providerDraftId?: string;
  attachments: Map<string, ComposeAttachment>;
  removedIds: Set<string>;
  controllers: Map<string, AbortController>;
  scheduleDriveDownload: ReturnType<typeof createConcurrencyLimiter>;
  bridge?: ComposeAttachmentSessionBridge;
  mountedBridge?: ComposeAttachmentSessionBridge;
};

const sessions = new Map<string, ComposeAttachmentSession>();

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", (event) => {
    if ((event as PageTransitionEvent).persisted) return;
    for (const key of Array.from(sessions.keys())) {
      disposeComposeAttachmentSession(key);
    }
  });
}

export function getOrCreateComposeAttachmentSession(
  key: string,
  bridge?: ComposeAttachmentSessionBridge,
): ComposeAttachmentSession {
  let session = sessions.get(key);
  if (!session) {
    session = {
      key,
      disposed: false,
      attachments: new Map(),
      removedIds: new Set(),
      controllers: new Map(),
      scheduleDriveDownload: createConcurrencyLimiter(
        MAX_CONCURRENT_DRIVE_DOWNLOADS,
      ),
      bridge,
      mountedBridge: bridge,
    };
    sessions.set(key, session);
  } else if (bridge && !session.mountedBridge) {
    session.bridge = bridge;
    session.mountedBridge = bridge;
  }
  return session;
}

export function getComposeAttachmentSession(
  key: string,
): ComposeAttachmentSession | undefined {
  return sessions.get(key);
}

/**
 * Connects a mounted composer instance to its draft session so downloads and
 * uploads survive pop out and close/reopen without dropping state.
 */
export function attachComposeAttachmentSessionBridge(
  key: string,
  bridge: ComposeAttachmentSessionBridge,
) {
  const existing = sessions.get(key);
  if (existing) {
    existing.bridge = bridge;
    existing.mountedBridge = bridge;
  }
  return () => {
    const current = sessions.get(key);
    if (!current) return;
    if (current.mountedBridge === bridge) {
      current.mountedBridge = undefined;
    }
  };
}

export function getSessionProviderDraftId(key: string) {
  return sessions.get(key)?.providerDraftId;
}

/**
 * Merges live session attachments (still downloading/uploading, failed, or
 * uploaded during handoff) into a mounting or remounting composer's list.
 */
export function mergeSessionAttachments(
  current: ComposeAttachment[],
  key: string,
): ComposeAttachment[] {
  const session = sessions.get(key);
  if (!session || session.disposed) return current;
  if (session.attachments.size === 0 && session.removedIds.size === 0) {
    return current;
  }

  let changed = false;
  const matchedSessionIds = new Set<string>();
  const kept: ComposeAttachment[] = [];

  for (const item of current) {
    if (
      session.removedIds.has(item.id) ||
      (item.draftAttachmentId && session.removedIds.has(item.draftAttachmentId))
    ) {
      changed = true;
      continue;
    }
    const sessionMatch = findMatchingSessionAttachment(session, item);
    if (sessionMatch) {
      matchedSessionIds.add(sessionMatch.id);
      if (sessionMatch.ravenDriveFileId && !item.ravenDriveFileId) {
        changed = true;
        kept.push({
          ...item,
          ravenDriveFileId: sessionMatch.ravenDriveFileId,
        });
        continue;
      }
      if (
        sessionMatch.status !== item.status ||
        sessionMatch.progress !== item.progress ||
        sessionMatch.error !== item.error ||
        sessionMatch.draftAttachmentId !== item.draftAttachmentId
      ) {
        changed = true;
        kept.push(sessionMatch);
        continue;
      }
    }
    kept.push(item);
  }

  for (const entry of session.attachments.values()) {
    if (matchedSessionIds.has(entry.id)) continue;
    changed = true;
    kept.push(entry);
  }

  return changed ? kept : current;
}

export function registerSessionAttachments(
  session: ComposeAttachmentSession,
  attachments: ComposeAttachment[],
) {
  const driveIds = new Set(
    attachments.flatMap((item) =>
      item.ravenDriveFileId ? [item.ravenDriveFileId] : [],
    ),
  );
  if (driveIds.size > 0) {
    for (const [id, existing] of session.attachments) {
      if (
        existing.status === "failed" &&
        existing.ravenDriveFileId &&
        driveIds.has(existing.ravenDriveFileId)
      ) {
        session.attachments.delete(id);
      }
    }
  }
  for (const attachment of attachments) {
    session.removedIds.delete(attachment.id);
    session.attachments.set(attachment.id, attachment);
  }
}

export function updateSessionAttachment(
  session: ComposeAttachmentSession,
  attachmentId: string,
  updater: (current: ComposeAttachment) => ComposeAttachment | null,
) {
  if (session.disposed || session.removedIds.has(attachmentId)) return;
  const previous = session.attachments.get(attachmentId);
  if (!previous) return;
  const next = updater(previous);
  if (next === null) {
    session.attachments.delete(attachmentId);
  } else {
    session.attachments.set(attachmentId, next);
  }
  const bridge = session.bridge;
  if (!bridge) return;
  const current = bridge.getAttachments();
  const exists = current.some((item) => item.id === attachmentId);
  if (next === null) {
    if (exists) {
      bridge.updateAttachments(
        current.filter((item) => item.id !== attachmentId),
      );
    }
    return;
  }
  bridge.updateAttachments(
    exists
      ? current.map((item) => (item.id === attachmentId ? next : item))
      : [...current, next],
  );
}

export function reconcileSessionAttachments(
  session: ComposeAttachmentSession,
  listed: DraftAttachment[],
  uploadedAttachment: ComposeAttachment,
) {
  if (session.disposed) return;
  session.attachments.set(uploadedAttachment.id, uploadedAttachment);
  const bridge = session.bridge;
  if (!bridge) return;
  bridge.setSavedToMailbox();
  const current = bridge.getAttachments();
  const exists = current.some((item) => item.id === uploadedAttachment.id);
  const withUploaded = exists
    ? current.map((item) =>
        item.id === uploadedAttachment.id ? uploadedAttachment : item,
      )
    : [...current, uploadedAttachment];
  const reconciled = mergeDraftAttachments(withUploaded, listed);
  for (const item of reconciled) {
    if (session.attachments.has(item.id)) {
      session.attachments.set(item.id, item);
    }
  }
  bridge.updateAttachments(reconciled);
  if (!session.mountedBridge) {
    // Persist immediately when the composer is closed so reopening sees it.
    bridge.flushDraft().catch(() => false);
  }
}

export function removeSessionAttachment(
  key: string,
  attachment: ComposeAttachment,
) {
  const session = sessions.get(key);
  if (!session) return;
  const controller = session.controllers.get(attachment.id);
  if (controller) {
    session.controllers.delete(attachment.id);
    controller.abort();
  }
  session.attachments.delete(attachment.id);
  session.removedIds.add(attachment.id);
  if (attachment.draftAttachmentId) {
    session.removedIds.add(attachment.draftAttachmentId);
  }
}

export function restoreSessionAttachment(
  key: string,
  attachment: ComposeAttachment,
) {
  const session = sessions.get(key);
  if (!session || session.disposed) return;
  session.removedIds.delete(attachment.id);
  if (attachment.draftAttachmentId) {
    session.removedIds.delete(attachment.draftAttachmentId);
  }
  session.attachments.set(attachment.id, attachment);
}

export function isSessionAttachmentPresent(
  session: ComposeAttachmentSession,
  attachmentId: string,
) {
  return (
    !session.disposed &&
    !session.removedIds.has(attachmentId) &&
    session.attachments.has(attachmentId)
  );
}

/**
 * Ends the compose attachment session when the email is sent, discarded, or
 * closed for good: aborts open Raven Drive downloads and prevents any finished
 * download from uploading afterwards.
 */
export function disposeComposeAttachmentSession(key: string) {
  const session = sessions.get(key);
  if (!session) return;
  session.disposed = true;
  for (const controller of session.controllers.values()) {
    controller.abort();
  }
  session.controllers.clear();
  session.attachments.clear();
  sessions.delete(key);
}

function findMatchingSessionAttachment(
  session: ComposeAttachmentSession,
  item: ComposeAttachment,
) {
  const byId = session.attachments.get(item.id);
  if (byId) return byId;
  if (!item.draftAttachmentId) return;
  for (const candidate of session.attachments.values()) {
    if (candidate.draftAttachmentId === item.draftAttachmentId) {
      return candidate;
    }
  }
  return;
}
