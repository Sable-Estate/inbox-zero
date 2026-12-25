export type ComposeAttachmentSession = {
  readonly key: string;
  disposed: boolean;
  controllers: Map<string, AbortController>;
};

const sessions = new Map<string, ComposeAttachmentSession>();

export function getOrCreateComposeAttachmentSession(
  key: string,
): ComposeAttachmentSession {
  let session = sessions.get(key);
  if (!session) {
    session = {
      key,
      disposed: false,
      controllers: new Map(),
    };
    sessions.set(key, session);
  }
  return session;
}

export function getComposeAttachmentSession(
  key: string,
): ComposeAttachmentSession | undefined {
  return sessions.get(key);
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
  sessions.delete(key);
}
