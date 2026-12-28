import { createHash } from "node:crypto";

export type ImapFailure =
  | "server_not_reached"
  | "password_refused"
  | "imap_disabled"
  | "sending_refused"
  | "throttled";

type FailureReason = "address" | "certificate" | "timeout" | "settings";

/**
 * Carries only fixed text: nothing from the server or the settings is copied
 * into the message, so a password can never end up in an error or a log.
 */
export class ImapConnectionError extends Error {
  readonly kind: ImapFailure;
  readonly reason?: FailureReason;
  readonly server: "imap" | "smtp";

  constructor(
    kind: ImapFailure,
    server: "imap" | "smtp",
    reason?: FailureReason,
  ) {
    super(FAILURE_TEXT[kind]);
    this.name = "ImapConnectionError";
    this.kind = kind;
    this.server = server;
    this.reason = reason;
  }
}

const FAILURE_TEXT: Record<ImapFailure, string> = {
  server_not_reached: "The mail server could not be reached",
  password_refused: "The mail server refused the password",
  imap_disabled: "IMAP is switched off for this mailbox",
  sending_refused: "The mail server refused to send",
  throttled: "The mail server asked to slow down",
};

type ErrorLike = {
  code?: unknown;
  responseText?: unknown;
  response?: unknown;
  serverResponseCode?: unknown;
  authenticationFailed?: unknown;
  responseCode?: unknown;
  message?: unknown;
};

const THROTTLE_TEXT =
  /unavailable|throttl|too many|slow down|rate limit|try again later/i;
const DISABLED_TEXT =
  /imap[^.]*(disabled|not enabled|turned off|switched off)|(disabled|not enabled|turned off)[^.]*imap|imap access/i;
const CERTIFICATE_CODE =
  /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH|ERR_TLS/i;

export function classifyImapError(
  error: unknown,
  server: "imap" | "smtp",
): ImapConnectionError {
  if (error instanceof ImapConnectionError) return error;
  const e = (error ?? {}) as ErrorLike;
  const code = typeof e.code === "string" ? e.code : "";
  const serverText = [e.responseText, e.response, e.serverResponseCode]
    .filter((v): v is string => typeof v === "string")
    .join(" ");

  if (
    THROTTLE_TEXT.test(serverText) ||
    /^(421|450|451|454)$/.test(String(e.responseCode ?? ""))
  ) {
    return new ImapConnectionError("throttled", server);
  }
  if (CERTIFICATE_CODE.test(code)) {
    return new ImapConnectionError("server_not_reached", server, "certificate");
  }
  if (server === "smtp") {
    if (
      code === "EAUTH" ||
      code === "EENVELOPE" ||
      /^5/.test(String(e.responseCode ?? ""))
    ) {
      return new ImapConnectionError("sending_refused", server);
    }
    return new ImapConnectionError(
      "server_not_reached",
      server,
      /TIMEDOUT|TIMEOUT/.test(code) ? "timeout" : undefined,
    );
  }
  const status = String(e.response ?? "").split(" ")[1] ?? "";
  const responseCode = String(e.serverResponseCode ?? "").toUpperCase();
  if (status === "BAD" || /^(UNAVAILABLE|SERVERBUG)$/.test(responseCode)) {
    return new ImapConnectionError("server_not_reached", server);
  }
  if (/^(LIMIT|INUSE)$/.test(responseCode)) {
    return new ImapConnectionError("throttled", server);
  }
  if (status === "NO") {
    if (DISABLED_TEXT.test(serverText)) {
      return new ImapConnectionError("imap_disabled", server);
    }
    return new ImapConnectionError("password_refused", server);
  }
  if (e.authenticationFailed === true) {
    // No tagged NO: the server did not turn the password down.
    return new ImapConnectionError("server_not_reached", server);
  }
  return new ImapConnectionError(
    "server_not_reached",
    server,
    /TIMEDOUT|TIMEOUT/.test(code) ? "timeout" : undefined,
  );
}

/**
 * The server refused a read, or answered it in a way that cannot be right
 * (a search with no list, a folder count the folder does not match). Fixed
 * text only, like ImapConnectionError, which it is not: the connection works.
 */
export class ImapReadRefusedError extends Error {
  constructor() {
    super("The mail server refused to read the folder");
    this.name = "ImapReadRefusedError";
  }
}

/** A read the server turned down: retrying later may work, nothing was read. */
export function isImapReadRefusal(error: unknown): boolean {
  if (error instanceof ImapReadRefusedError) return true;
  const e = (error ?? {}) as { responseStatus?: unknown; code?: unknown };
  return (
    (e.responseStatus === "NO" || e.responseStatus === "BAD") &&
    e.code !== "ETHROTTLE"
  );
}

/**
 * What a warning may log of an error: one of our own kinds, or the short code
 * the server or the network gave. Server text can name a folder or a person,
 * so the whole error goes to trace only.
 */
export function errorCode(error: unknown): string {
  if (error instanceof ImapConnectionError) return error.kind;
  if (error instanceof ImapBodyMissingError) return "body_missing";
  if (error instanceof ImapReadRefusedError) return "read_refused";
  const e = (error ?? {}) as {
    serverResponseCode?: unknown;
    code?: unknown;
    responseStatus?: unknown;
  };
  for (const value of [e.serverResponseCode, e.code, e.responseStatus]) {
    if (typeof value === "string" && SHORT_CODE.test(value)) return value;
  }
  return "unknown";
}

export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

const SHORT_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/**
 * How a warning names a folder: folder names are the person's own words, so
 * only a short hash of the path is logged. The trace has the path.
 */
export function folderLogId(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 12);
}

/**
 * FETCH answered for a message that is still in the folder, but without its
 * body. A refused read: the folder stays where it was.
 */
export class ImapBodyMissingError extends ImapReadRefusedError {
  constructor() {
    super();
    this.name = "ImapBodyMissingError";
  }
}
