import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { SMTPServer } from "smtp-server";

/**
 * A made-up IMAP and SMTP server for tests. It listens on 127.0.0.1 only, keeps
 * everything in memory, and has switches for the server behaviours the IMAP
 * provider has to cope with. Never imported by application code.
 */

export type FakeMailSwitches = {
  noMove: boolean;
  noCondstore: boolean;
  noObjectId: boolean;
  noUtf8Search: boolean;
  noSpecialUse: boolean;
  noUidPlus: boolean;
  imapDisabled: boolean;
  smtpRefuses: boolean;
  /** Every login is answered with a slow-down response. */
  slowDown: boolean;
  /** The SMTP connection is cut after the message data, before the reply. */
  cutAfterData: boolean;
  /** The server stores a copy in Sent itself after SMTP accepts a message. */
  copyToSent: boolean;
};

export type FakeReadCommand = "SEARCH" | "STATUS" | "FETCH" | "SELECT" | "LIST";

/**
 * A read the server answers differently: refused with NO, the connection
 * dropped part way, an empty SEARCH, a STATUS without UIDNEXT or UNSEEN, a LIST
 * without folders, or a FETCH that leaves out the message body (and, with
 * "noBodyThenGone", expunges those messages right after; with "noContent",
 * leaves out every part, headers too). `folder` limits it to one folder (all when left out);
 * `when` is "once" (the default), "always" or the nth matching command.
 */
export type FakeFault = {
  command: FakeReadCommand;
  action:
    | "refuse"
    | "drop"
    | "empty"
    | "noUidNext"
    | "noUnseen"
    | "noFolders"
    | "noBody"
    | "noBodyThenGone"
    | "noContent";
  folder?: string;
  when?: "once" | "always" | { nth: number };
};

export type FakeMessage = {
  uid: number;
  flags: Set<string>;
  internalDate: Date;
  source: Buffer;
  modseq: number;
  emailId: string;
};

export type FakeFolder = {
  name: string;
  attributes: string[];
  uidValidity: number;
  uidNext: number;
  highestModseq: number;
  messages: FakeMessage[];
};

export type FakeSmtpDelivery = { from: string; to: string[]; source: Buffer };

export type FakeMailServer = {
  host: string;
  imapPort: number;
  smtpPort: number;
  ca: string;
  user: string;
  password: string;
  switches: FakeMailSwitches;
  folders: Map<string, FakeFolder>;
  deliveries: FakeSmtpDelivery[];
  /** Plain-text log of every IMAP and SMTP line the server saw, for leak checks. */
  wire: string[];
  imapConnections: { open: number; max: number; total: number };
  commands: string[];
  /** Every command that names or runs in a folder, with that folder. */
  folderCommands: Array<{ command: string; folder: string }>;
  faults: FakeFault[];
  addFault(fault: FakeFault): void;
  addMessage(
    folder: string,
    source: string | Buffer,
    options?: { flags?: string[]; date?: Date },
  ): FakeMessage;
  changeUidValidity(folder: string): void;
  close(): Promise<void>;
};

const DEFAULT_SWITCHES: FakeMailSwitches = {
  noMove: false,
  noCondstore: false,
  noObjectId: false,
  noUtf8Search: false,
  noSpecialUse: false,
  noUidPlus: false,
  imapDisabled: false,
  smtpRefuses: false,
  slowDown: false,
  cutAfterData: false,
  copyToSent: false,
};

let certificate: { key: string; cert: string } | undefined;

export function getTestCertificate() {
  if (certificate) return certificate;
  const directory = mkdtempSync(path.join(tmpdir(), "fake-mail-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        // An RSA key is a search for primes: seconds on a busy machine, inside
        // the first test's time limit. An EC key costs a few milliseconds.
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        path.join(directory, "key.pem"),
        "-out",
        path.join(directory, "cert.pem"),
        "-days",
        "2",
        "-subj",
        "/CN=mail.example.test",
        "-addext",
        "subjectAltName=DNS:mail.example.test,DNS:localhost,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    certificate = {
      key: readFileSync(path.join(directory, "key.pem"), "utf8"),
      cert: readFileSync(path.join(directory, "cert.pem"), "utf8"),
    };
    return certificate;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function startFakeMailServer(
  options: {
    switches?: Partial<FakeMailSwitches>;
    imapSecurity?: "tls" | "starttls" | "plain";
    smtpSecurity?: "tls" | "starttls" | "plain";
    folders?: Array<{ name: string; attributes?: string[] }>;
    user?: string;
    password?: string;
  } = {},
): Promise<FakeMailServer> {
  const cert = getTestCertificate();
  const imapSecurity = options.imapSecurity ?? "tls";
  const smtpSecurity = options.smtpSecurity ?? "tls";
  const faultCounts = new Map<FakeFault, number>();
  const server: FakeMailServer = {
    host: "127.0.0.1",
    imapPort: 0,
    smtpPort: 0,
    ca: cert.cert,
    user: options.user ?? "person@example.test",
    password: options.password ?? "made-up-password-1",
    switches: { ...DEFAULT_SWITCHES, ...options.switches },
    folders: new Map(),
    deliveries: [],
    wire: [],
    imapConnections: { open: 0, max: 0, total: 0 },
    commands: [],
    folderCommands: [],
    faults: [],
    addFault(fault) {
      server.faults.push(fault);
      faultCounts.set(fault, 0);
    },
    addMessage(folderName, source, opts = {}) {
      const folder = requireFolder(server, folderName);
      return appendMessage(folder, toBuffer(source), opts.flags, opts.date);
    },
    changeUidValidity(folderName) {
      const folder = requireFolder(server, folderName);
      folder.uidValidity += 1000;
      folder.uidNext = 1;
      folder.messages = [];
    },
    close: async () => {},
  };

  faultsSeen.set(server, faultCounts);
  for (const folder of options.folders ?? [
    { name: "INBOX" },
    { name: "Sent", attributes: ["\\Sent"] },
    { name: "Drafts", attributes: ["\\Drafts"] },
    { name: "Trash", attributes: ["\\Trash"] },
    { name: "Junk", attributes: ["\\Junk"] },
    { name: "Archive", attributes: ["\\Archive"] },
  ]) {
    server.folders.set(folder.name, {
      name: folder.name,
      attributes: folder.attributes ?? [],
      uidValidity: 1_700_000_000 + server.folders.size,
      uidNext: 1,
      highestModseq: 1,
      messages: [],
    });
  }

  const sockets = new Set<net.Socket>();
  const imapServer = (
    imapSecurity === "tls"
      ? tls.createServer({ key: cert.key, cert: cert.cert })
      : net.createServer()
  ) as net.Server;
  const onConnection = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    new ImapSession(server, socket, cert, imapSecurity === "starttls");
  };
  imapServer.on(
    imapSecurity === "tls" ? "secureConnection" : "connection",
    onConnection,
  );
  await new Promise<void>((resolve) =>
    imapServer.listen(0, "127.0.0.1", resolve),
  );
  server.imapPort = (imapServer.address() as net.AddressInfo).port;

  const smtp = new SMTPServer({
    secure: smtpSecurity === "tls",
    key: cert.key,
    cert: cert.cert,
    authOptional: false,
    allowInsecureAuth: smtpSecurity === "plain",
    disabledCommands:
      smtpSecurity === "plain"
        ? ["STARTTLS"]
        : smtpSecurity === "tls"
          ? []
          : [],
    onAuth(auth, _session, callback) {
      server.wire.push(`SMTP AUTH ${auth.method}`);
      if (
        auth.username === server.user &&
        auth.password === server.password &&
        !server.switches.smtpRefuses
      ) {
        callback(null, { user: auth.username });
        return;
      }
      callback(new Error("Invalid login"));
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", () => {
        const source = Buffer.concat(chunks);
        server.deliveries.push({
          from: session.envelope.mailFrom
            ? session.envelope.mailFrom.address
            : "",
          to: session.envelope.rcptTo.map((r) => r.address),
          source,
        });
        if (server.switches.copyToSent) {
          const sent = server.folders.get("Sent");
          if (sent) appendMessage(sent, source, ["\\Seen"]);
        }
        if (server.switches.cutAfterData) {
          // Drop the connection without the reply: the message is already taken.
          (session as unknown as { socket?: net.Socket }).socket?.destroy();
          for (const socket of smtpSockets) socket.destroy();
          return;
        }
        callback(null);
      });
    },
  });
  const smtpSockets = new Set<net.Socket>();
  smtp.server.on("connection", (socket: net.Socket) => {
    smtpSockets.add(socket);
    socket.on("close", () => smtpSockets.delete(socket));
  });
  smtp.server.on("secureConnection", (socket: net.Socket) => {
    smtpSockets.add(socket);
    socket.on("close", () => smtpSockets.delete(socket));
  });
  await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
  server.smtpPort = (smtp.server.address() as net.AddressInfo).port;

  server.close = async () => {
    for (const socket of sockets) socket.destroy();
    for (const socket of smtpSockets) socket.destroy();
    await new Promise<void>((resolve) => imapServer.close(() => resolve()));
    await new Promise<void>((resolve) => smtp.close(() => resolve()));
  };
  return server;
}

const faultsSeen = new WeakMap<FakeMailServer, Map<FakeFault, number>>();

/** The fault that applies to this command now, counting it as seen. */
function takeFault(
  server: FakeMailServer,
  command: FakeReadCommand,
  folder: string | null,
): FakeFault | null {
  const counts = faultsSeen.get(server);
  if (!counts) return null;
  for (const fault of [...server.faults]) {
    if (fault.command !== command) continue;
    if (fault.folder !== undefined && fault.folder !== folder) continue;
    const seen = (counts.get(fault) ?? 0) + 1;
    counts.set(fault, seen);
    const when = fault.when ?? "once";
    if (when === "always") return fault;
    if (when === "once") {
      server.faults.splice(server.faults.indexOf(fault), 1);
      return fault;
    }
    if (seen === when.nth) return fault;
  }
  return null;
}

function requireFolder(server: FakeMailServer, name: string) {
  const folder = server.folders.get(name);
  if (!folder) throw new Error(`No such folder ${name}`);
  return folder;
}

function toBuffer(source: string | Buffer) {
  return Buffer.isBuffer(source) ? source : Buffer.from(source, "utf8");
}

function appendMessage(
  folder: FakeFolder,
  source: Buffer,
  flags: string[] = [],
  date: Date = new Date("2026-01-15T10:00:00Z"),
  emailId?: string,
): FakeMessage {
  folder.highestModseq += 1;
  const message: FakeMessage = {
    uid: folder.uidNext,
    flags: new Set(flags),
    internalDate: date,
    source,
    modseq: folder.highestModseq,
    emailId:
      emailId ??
      `E${folder.uidValidity}-${folder.uidNext}-${Math.random().toString(36).slice(2, 8)}`,
  };
  folder.uidNext += 1;
  folder.messages.push(message);
  return message;
}

type Token =
  | { type: "atom"; value: string }
  | { type: "string"; value: string }
  | { type: "list"; value: Token[] };

class ImapSession {
  private buffer = Buffer.alloc(0);
  private authenticated = false;
  private selected: FakeFolder | null = null;
  private condstoreEnabled = false;
  private busy = false;
  private readonly queue: Array<() => void> = [];
  private socket: net.Socket;
  private readonly server: FakeMailServer;
  private readonly cert: { key: string; cert: string };
  private readonly starttls: boolean;

  constructor(
    server: FakeMailServer,
    socket: net.Socket,
    cert: { key: string; cert: string },
    starttls: boolean,
  ) {
    this.server = server;
    this.cert = cert;
    this.starttls = starttls;
    this.socket = socket;
    server.imapConnections.open += 1;
    server.imapConnections.total += 1;
    server.imapConnections.max = Math.max(
      server.imapConnections.max,
      server.imapConnections.open,
    );
    this.attach(socket);
    this.write(`* OK [CAPABILITY ${this.capability()}] Fake ready\r\n`);
  }

  private attach(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (data) => {
      this.buffer = Buffer.concat([this.buffer, data]);
      this.pump();
    });
    socket.on("close", () => {
      this.server.imapConnections.open -= 1;
    });
    socket.on("error", () => {});
  }

  private capability() {
    const s = this.server.switches;
    const caps = [
      "IMAP4rev1",
      "LITERAL+",
      "ID",
      "ENABLE",
      "NAMESPACE",
      "UNSELECT",
    ];
    if (!s.noMove) caps.push("MOVE");
    if (!s.noCondstore) caps.push("CONDSTORE");
    if (!s.noObjectId) caps.push("OBJECTID");
    if (!s.noSpecialUse) caps.push("SPECIAL-USE");
    if (!s.noUidPlus) caps.push("UIDPLUS");
    if (!s.noUtf8Search) caps.push("UTF8=ACCEPT");
    if (this.starttls && !(this.socket instanceof tls.TLSSocket)) {
      caps.push("STARTTLS", "LOGINDISABLED");
    } else {
      caps.push("AUTH=PLAIN", "SASL-IR");
    }
    return caps.join(" ");
  }

  private write(text: string | Buffer) {
    if (!this.socket.destroyed) this.socket.write(text);
  }

  private pump() {
    for (;;) {
      if (this.literalSize !== null) {
        if (this.buffer.length < this.literalSize) return;
        this.current.literals.push(this.buffer.subarray(0, this.literalSize));
        this.current.text += `\u0000${this.current.literals.length - 1}\u0000`;
        this.buffer = this.buffer.subarray(this.literalSize);
        this.literalSize = null;
        continue;
      }
      const end = this.buffer.indexOf("\r\n");
      if (end === -1) return;
      const line = this.buffer.subarray(0, end).toString("binary");
      this.buffer = this.buffer.subarray(end + 2);
      const literal = /\{(\d+)(\+?)\}$/.exec(line);
      if (literal) {
        this.current.text += line.slice(0, literal.index);
        if (!literal[2]) this.write("+ go ahead\r\n");
        this.literalSize = Number(literal[1]);
        continue;
      }
      const command = {
        text: this.current.text + line,
        literals: this.current.literals,
      };
      this.current = { text: "", literals: [] };
      this.enqueue(() => this.handle(command.text, command.literals));
    }
  }

  private literalSize: number | null = null;
  private current: { text: string; literals: Buffer[] } = {
    text: "",
    literals: [],
  };

  private enqueue(job: () => void) {
    this.queue.push(job);
    this.drain();
  }

  private drain() {
    if (this.busy) return;
    const job = this.queue.shift();
    if (!job) return;
    this.busy = true;
    try {
      job();
    } finally {
      this.busy = false;
    }
    this.drain();
  }

  private authContinuation: string | null = null;
  /** A changed answer for the command being handled now. */
  private fault: FakeFault["action"] | null = null;

  /** Writes the start of the answer, then cuts the connection. */
  private dropDuring(
    read: FakeReadCommand,
    tag: string,
    args: Token[],
    byUid: boolean,
  ) {
    const socket = this.socket;
    const written: Buffer[] = [];
    this.socket = {
      destroyed: false,
      write: (data: string | Buffer) => {
        written.push(
          Buffer.isBuffer(data) ? data : Buffer.from(data, "binary"),
        );
        return true;
      },
    } as unknown as net.Socket;
    try {
      if (read === "FETCH") this.fetch(tag, args, byUid);
      else if (read === "SEARCH") this.search(tag, args, byUid);
    } finally {
      this.socket = socket;
    }
    const answer = Buffer.concat(written);
    if (answer.length > 0 && !socket.destroyed)
      socket.write(answer.subarray(0, Math.floor(answer.length / 2)));
    socket.destroy();
  }

  private handle(line: string, literals: Buffer[]) {
    if (this.authContinuation !== null) {
      const tag = this.authContinuation;
      this.authContinuation = null;
      this.dispatch(
        tag,
        "AUTHENTICATE",
        [
          { type: "atom", value: "PLAIN" },
          { type: "atom", value: line.trim() },
        ],
        false,
      );
      return;
    }
    const space = line.indexOf(" ");
    const tag = space === -1 ? line : line.slice(0, space);
    const rest = space === -1 ? "" : line.slice(space + 1);
    const tokens = tokenize(rest, literals);
    const first = tokens[0];
    if (first?.type !== "atom") {
      this.write(`${tag} BAD Missing command\r\n`);
      return;
    }
    let command = first.value.toUpperCase();
    let args = tokens.slice(1);
    let byUid = false;
    if (command === "UID") {
      byUid = true;
      const next = args[0];
      command = next && next.type === "atom" ? next.value.toUpperCase() : "";
      args = args.slice(1);
    }
    // Never record login arguments: the password must not reach this log.
    this.server.commands.push(byUid ? `UID ${command}` : command);
    this.server.wire.push(
      command === "LOGIN" || command === "AUTHENTICATE"
        ? `C: ${command} <redacted>`
        : `C: ${command}`,
    );
    try {
      this.dispatch(tag, command, args, byUid);
    } catch (error) {
      this.write(`${tag} BAD ${(error as Error).message}\r\n`);
    } finally {
      this.fault = null;
    }
  }

  private requireAuth(tag: string) {
    if (!this.authenticated) {
      this.write(`${tag} NO Not authenticated\r\n`);
      return false;
    }
    return true;
  }

  private dispatch(
    tag: string,
    command: string,
    args: Token[],
    byUid: boolean,
  ) {
    const s = this.server.switches;
    const read = readCommandOf(command);
    if (read) {
      const folder =
        read === "STATUS" || read === "SELECT"
          ? (this.findFolder(tokenValue(args[0]))?.name ??
            decodeUtf7(tokenValue(args[0])))
          : read === "LIST"
            ? null
            : (this.selected?.name ?? null);
      if (folder !== null)
        this.server.folderCommands.push({ command: read, folder });
      // The root LIST only asks for the separator.
      const rootList = read === "LIST" && tokenValue(args[1]) === "";
      const fault =
        this.authenticated && !rootList
          ? takeFault(this.server, read, folder)
          : null;
      if (fault?.action === "refuse") {
        if (read === "SELECT") this.selected = null;
        this.write(`${tag} NO Made-up refusal\r\n`);
        return;
      }
      if (fault?.action === "drop") {
        this.dropDuring(read, tag, args, byUid);
        return;
      }
      if (fault) this.fault = fault.action;
    }
    switch (command) {
      case "CAPABILITY":
        this.write(`* CAPABILITY ${this.capability()}\r\n${tag} OK done\r\n`);
        return;
      case "NOOP":
      case "CHECK":
        this.write(`${tag} OK done\r\n`);
        return;
      case "ID":
        this.write(`* ID NIL\r\n${tag} OK done\r\n`);
        return;
      case "STARTTLS": {
        this.write(`${tag} OK Begin TLS\r\n`);
        const secure = new tls.TLSSocket(this.socket, {
          isServer: true,
          key: this.cert.key,
          cert: this.cert.cert,
        });
        this.socket.removeAllListeners("data");
        this.attach(secure);
        return;
      }
      case "LOGOUT":
        this.write(`* BYE bye\r\n${tag} OK done\r\n`);
        this.socket.end();
        return;
      case "LOGIN":
      case "AUTHENTICATE": {
        if (s.slowDown) {
          this.write(
            `${tag} NO [UNAVAILABLE] Too many requests, slow down\r\n`,
          );
          return;
        }
        if (s.imapDisabled) {
          this.write(
            `${tag} NO [AUTHENTICATIONFAILED] IMAP access is disabled for this account\r\n`,
          );
          return;
        }
        if (command === "AUTHENTICATE" && !args[1]) {
          this.authContinuation = tag;
          this.write("+ \r\n");
          return;
        }
        let user = "";
        let password = "";
        if (command === "LOGIN") {
          user = tokenValue(args[0]);
          password = tokenValue(args[1]);
        } else {
          const decoded = Buffer.from(
            tokenValue(args[1]) || "",
            "base64",
          ).toString("utf8");
          const parts = decoded.split("\u0000");
          user = parts[1] ?? "";
          password = parts[2] ?? "";
        }
        if (user !== this.server.user || password !== this.server.password) {
          this.write(
            `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`,
          );
          return;
        }
        this.authenticated = true;
        this.write(`${tag} OK [CAPABILITY ${this.capability()}] Logged in\r\n`);
        return;
      }
      case "ENABLE": {
        if (!this.requireAuth(tag)) return;
        const enabled = args
          .map((a) => tokenValue(a).toUpperCase())
          .filter((a) => a === "CONDSTORE" && !s.noCondstore);
        if (enabled.length > 0) this.condstoreEnabled = true;
        this.write(`* ENABLED ${enabled.join(" ")}\r\n${tag} OK done\r\n`);
        return;
      }
      case "NAMESPACE":
        this.write(`* NAMESPACE (("" "/")) NIL NIL\r\n${tag} OK done\r\n`);
        return;
      case "LIST":
      case "LSUB": {
        if (!this.requireAuth(tag)) return;
        const reference = tokenValue(args[0]);
        const pattern = tokenValue(args[1]);
        if (pattern === "") {
          this.write(`* ${command} (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
          return;
        }
        const regex = new RegExp(
          `^${(reference + pattern)
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*")
            .replace(/%/g, "[^/]*")}$`,
        );
        let out = "";
        for (const folder of this.server.folders.values()) {
          if (this.fault === "noFolders") break;
          if (!regex.test(folder.name)) continue;
          const attributes = [...(s.noSpecialUse ? [] : folder.attributes)];
          out += `* ${command} (${attributes.join(" ")}) "/" ${quote(encodeUtf7(folder.name))}\r\n`;
        }
        this.write(`${out}${tag} OK done\r\n`);
        return;
      }
      case "STATUS": {
        if (!this.requireAuth(tag)) return;
        const folder = this.findFolder(tokenValue(args[0]));
        if (!folder) {
          this.write(`${tag} NO [NONEXISTENT] No such folder\r\n`);
          return;
        }
        const items = (args[1]?.type === "list" ? args[1].value : []).map((i) =>
          tokenValue(i).toUpperCase(),
        );
        const parts: string[] = [];
        for (const item of items) {
          if (item === "MESSAGES")
            parts.push(`MESSAGES ${folder.messages.length}`);
          if (item === "UIDNEXT" && this.fault !== "noUidNext")
            parts.push(`UIDNEXT ${folder.uidNext}`);
          if (item === "UIDVALIDITY")
            parts.push(`UIDVALIDITY ${folder.uidValidity}`);
          if (item === "UNSEEN" && this.fault !== "noUnseen")
            parts.push(
              `UNSEEN ${folder.messages.filter((m) => !m.flags.has("\\Seen")).length}`,
            );
          if (item === "RECENT") parts.push("RECENT 0");
          if (item === "HIGHESTMODSEQ" && !s.noCondstore)
            parts.push(`HIGHESTMODSEQ ${folder.highestModseq}`);
        }
        this.write(
          `* STATUS ${quote(encodeUtf7(folder.name))} (${parts.join(" ")})\r\n${tag} OK done\r\n`,
        );
        return;
      }
      case "SELECT":
      case "EXAMINE": {
        if (!this.requireAuth(tag)) return;
        const folder = this.findFolder(tokenValue(args[0]));
        if (!folder) {
          this.selected = null;
          this.write(`${tag} NO [NONEXISTENT] No such folder\r\n`);
          return;
        }
        this.selected = folder;
        if (args[1]?.type === "list") {
          const params = args[1].value.map((v) => tokenValue(v).toUpperCase());
          if (params.includes("CONDSTORE") && !s.noCondstore)
            this.condstoreEnabled = true;
        }
        let out = `* ${folder.messages.length} EXISTS\r\n* 0 RECENT\r\n`;
        out += "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n";
        out +=
          "* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] ok\r\n";
        out += `* OK [UIDVALIDITY ${folder.uidValidity}] ok\r\n`;
        out += `* OK [UIDNEXT ${folder.uidNext}] ok\r\n`;
        if (!s.noCondstore && this.condstoreEnabled) {
          out += `* OK [HIGHESTMODSEQ ${folder.highestModseq}] ok\r\n`;
        }
        if (!s.noObjectId)
          out += `* OK [MAILBOXID (F${folder.uidValidity})] ok\r\n`;
        this.write(`${out}${tag} OK [READ-WRITE] done\r\n`);
        return;
      }
      case "CLOSE":
      case "UNSELECT":
        this.selected = null;
        this.write(`${tag} OK done\r\n`);
        return;
      case "CREATE": {
        if (!this.requireAuth(tag)) return;
        const name = decodeUtf7(tokenValue(args[0]));
        if (this.server.folders.has(name)) {
          this.write(`${tag} NO [ALREADYEXISTS] exists\r\n`);
          return;
        }
        this.server.folders.set(name, {
          name,
          attributes: [],
          uidValidity: 1_800_000_000 + this.server.folders.size,
          uidNext: 1,
          highestModseq: 1,
          messages: [],
        });
        this.write(`${tag} OK done\r\n`);
        return;
      }
      case "DELETE": {
        const name = decodeUtf7(tokenValue(args[0]));
        this.server.folders.delete(name);
        this.write(`${tag} OK done\r\n`);
        return;
      }
      case "RENAME": {
        const from = this.findFolder(tokenValue(args[0]));
        const to = decodeUtf7(tokenValue(args[1]));
        if (!from) {
          this.write(`${tag} NO nope\r\n`);
          return;
        }
        this.server.folders.delete(from.name);
        from.name = to;
        this.server.folders.set(to, from);
        this.write(`${tag} OK done\r\n`);
        return;
      }
      case "SUBSCRIBE":
      case "UNSUBSCRIBE":
        this.write(`${tag} OK done\r\n`);
        return;
      case "APPEND":
        this.append(tag, args);
        return;
      case "FETCH":
        this.fetch(tag, args, byUid);
        return;
      case "SEARCH":
        this.search(tag, args, byUid);
        return;
      case "STORE":
        this.store(tag, args, byUid);
        return;
      case "COPY":
      case "MOVE":
        this.copyOrMove(tag, command, args, byUid);
        return;
      case "EXPUNGE":
        this.expunge(tag, byUid ? parseSet(tokenValue(args[0])) : null);
        return;
      default:
        this.write(`${tag} BAD Unknown command ${command}\r\n`);
    }
  }

  private findFolder(encodedName: string) {
    const name = decodeUtf7(encodedName);
    if (name.toUpperCase() === "INBOX") return this.server.folders.get("INBOX");
    return this.server.folders.get(name);
  }

  private append(tag: string, args: Token[]) {
    if (!this.requireAuth(tag)) return;
    const folder = this.findFolder(tokenValue(args[0]));
    if (!folder) {
      this.write(`${tag} NO [TRYCREATE] No such folder\r\n`);
      return;
    }
    let flags: string[] = [];
    let date: Date | undefined;
    let literal: Token | undefined;
    for (const token of args.slice(1)) {
      if (token.type === "list") flags = token.value.map((t) => tokenValue(t));
      else if (
        token.type === "string" &&
        !literal &&
        /^\d{1,2}-\w{3}-\d{4}/.test(token.value)
      )
        date = new Date(token.value);
      else literal = token;
    }
    const body =
      literal && literal.type === "string"
        ? Buffer.from(literal.value, "binary")
        : Buffer.alloc(0);
    const message = appendMessage(folder, body, flags, date);
    const uidplus = this.server.switches.noUidPlus
      ? ""
      : `[APPENDUID ${folder.uidValidity} ${message.uid}] `;
    this.write(`${tag} OK ${uidplus}done\r\n`);
  }

  private resolveSet(set: string, byUid: boolean): FakeMessage[] {
    const folder = this.selected;
    if (!folder) return [];
    const ranges = parseSet(set);
    const last = byUid
      ? Math.max(0, ...folder.messages.map((m) => m.uid))
      : folder.messages.length;
    return folder.messages.filter((message, index) => {
      const value = byUid ? message.uid : index + 1;
      return ranges.some(([from, to]) => {
        const lo = from === -1 ? last : from;
        const hi = to === -1 ? last : to;
        return value >= Math.min(lo, hi) && value <= Math.max(lo, hi);
      });
    });
  }

  private fetch(tag: string, args: Token[], byUid: boolean) {
    const folder = this.selected;
    if (!folder) {
      this.write(`${tag} NO No folder selected\r\n`);
      return;
    }
    let messages = this.resolveSet(tokenValue(args[0]), byUid);
    const itemsToken = args[1];
    const itemTokens =
      itemsToken?.type === "list"
        ? itemsToken.value
        : itemsToken
          ? [itemsToken]
          : [];
    let items = itemTokens.map((t) => itemKey(t));
    const modifiers =
      args[2]?.type === "list"
        ? args[2].value.map((t) => tokenValue(t).toUpperCase())
        : [];
    const changedIndex = modifiers.indexOf("CHANGEDSINCE");
    if (changedIndex !== -1) {
      const since = Number(modifiers[changedIndex + 1]);
      messages = messages.filter((m) => m.modseq > since);
      if (!items.includes("MODSEQ")) items.push("MODSEQ");
    }
    if (byUid && !items.includes("UID")) items = ["UID", ...items];
    const noBody = this.fault === "noBody" || this.fault === "noBodyThenGone";
    for (const message of messages) {
      const seq = folder.messages.indexOf(message) + 1;
      const parts: Buffer[] = [];
      for (const item of items) {
        if (item === "UID") parts.push(Buffer.from(`UID ${message.uid}`));
        else if (item === "FLAGS")
          parts.push(
            Buffer.from(`FLAGS (${[...message.flags].join(" ")})`, "binary"),
          );
        else if (item === "INTERNALDATE")
          parts.push(
            Buffer.from(
              `INTERNALDATE "${formatInternalDate(message.internalDate)}"`,
              "binary",
            ),
          );
        else if (item === "RFC822.SIZE")
          parts.push(
            Buffer.from(`RFC822.SIZE ${message.source.length}`, "binary"),
          );
        else if (item === "MODSEQ")
          parts.push(Buffer.from(`MODSEQ (${message.modseq})`, "binary"));
        else if (item === "EMAILID")
          parts.push(Buffer.from(`EMAILID (${message.emailId})`, "binary"));
        else if (item === "BODYSTRUCTURE")
          parts.push(
            Buffer.from(
              `BODYSTRUCTURE ${bodyStructure(message.source)}`,
              "binary",
            ),
          );
        else if (item.startsWith("BODY[") || item.startsWith("BODY.PEEK[")) {
          const section = item.slice(item.indexOf("[") + 1, item.indexOf("]"));
          if (noBody && section === "") continue;
          if (this.fault === "noContent") continue;
          const partial = /<(\d+)\.(\d+)>$/.exec(item);
          let data = sectionData(message.source, section);
          if (partial) {
            data = data.subarray(
              Number(partial[1]),
              Number(partial[1]) + Number(partial[2]),
            );
          }
          parts.push(
            Buffer.concat([
              Buffer.from(
                `BODY[${section}]${partial ? `<${partial[1]}>` : ""} {${data.length}}\r\n`,
                "binary",
              ),
              data,
            ]),
          );
          if (!item.startsWith("BODY.PEEK") && !message.flags.has("\\Seen")) {
            message.flags.add("\\Seen");
          }
        } else if (item === "RFC822") {
          parts.push(
            Buffer.concat([
              Buffer.from(`RFC822 {${message.source.length}}\r\n`),
              message.source,
            ]),
          );
        }
      }
      const joined: Buffer[] = [];
      for (const [index, part] of parts.entries()) {
        if (index > 0) joined.push(Buffer.from(" "));
        joined.push(part);
      }
      this.write(
        Buffer.concat([
          Buffer.from(`* ${seq} FETCH (`),
          ...joined,
          Buffer.from(")\r\n"),
        ]),
      );
    }
    if (this.fault === "noBodyThenGone") {
      folder.messages = folder.messages.filter((m) => !messages.includes(m));
    }
    this.write(`${tag} OK done\r\n`);
  }

  private store(tag: string, args: Token[], byUid: boolean) {
    const folder = this.selected;
    if (!folder) {
      this.write(`${tag} NO No folder selected\r\n`);
      return;
    }
    const messages = this.resolveSet(tokenValue(args[0]), byUid);
    let cursor = 1;
    if (args[cursor]?.type === "list") cursor += 1; // (UNCHANGEDSINCE n)
    const mode = tokenValue(args[cursor]).toUpperCase();
    const flagToken = args[cursor + 1];
    const flags =
      flagToken?.type === "list"
        ? flagToken.value.map((v) => tokenValue(v))
        : [tokenValue(flagToken)];
    const silent = mode.includes(".SILENT");
    for (const message of messages) {
      if (mode.startsWith("+FLAGS"))
        for (const f of flags) message.flags.add(f);
      else if (mode.startsWith("-FLAGS"))
        for (const f of flags) message.flags.delete(f);
      else {
        message.flags.clear();
        for (const f of flags) message.flags.add(f);
      }
      folder.highestModseq += 1;
      message.modseq = folder.highestModseq;
      if (!silent) {
        const seq = folder.messages.indexOf(message) + 1;
        this.write(
          `* ${seq} FETCH (UID ${message.uid} FLAGS (${[...message.flags].join(" ")})${this.condstoreEnabled ? ` MODSEQ (${message.modseq})` : ""})\r\n`,
        );
      }
    }
    this.write(`${tag} OK done\r\n`);
  }

  private copyOrMove(
    tag: string,
    command: string,
    args: Token[],
    byUid: boolean,
  ) {
    const source = this.selected;
    if (!source) {
      this.write(`${tag} NO No folder selected\r\n`);
      return;
    }
    if (command === "MOVE" && this.server.switches.noMove) {
      this.write(`${tag} BAD MOVE not supported\r\n`);
      return;
    }
    const target = this.findFolder(tokenValue(args[1]));
    if (!target) {
      this.write(`${tag} NO [TRYCREATE] No such folder\r\n`);
      return;
    }
    const messages = this.resolveSet(tokenValue(args[0]), byUid);
    const copies: Array<[number, number]> = [];
    for (const message of messages) {
      const copy = appendMessage(
        target,
        message.source,
        [...message.flags],
        message.internalDate,
        this.server.switches.noObjectId ? undefined : message.emailId,
      );
      copies.push([message.uid, copy.uid]);
    }
    const copyUid =
      copies.length && !this.server.switches.noUidPlus
        ? `[COPYUID ${target.uidValidity} ${copies.map((c) => c[0]).join(",")} ${copies.map((c) => c[1]).join(",")}] `
        : "";
    if (command === "MOVE") {
      let out = `* OK ${copyUid}\r\n`;
      for (const message of messages) {
        const seq = source.messages.indexOf(message) + 1;
        source.messages.splice(seq - 1, 1);
        out += `* ${seq} EXPUNGE\r\n`;
      }
      this.write(`${out}${tag} OK done\r\n`);
      return;
    }
    this.write(`${tag} OK ${copyUid}done\r\n`);
  }

  private expunge(tag: string, uidRanges: Array<[number, number]> | null) {
    const folder = this.selected;
    if (!folder) {
      this.write(`${tag} NO No folder selected\r\n`);
      return;
    }
    if (uidRanges && this.server.switches.noUidPlus) {
      this.write(`${tag} BAD UID EXPUNGE not supported\r\n`);
      return;
    }
    let out = "";
    for (let index = folder.messages.length - 1; index >= 0; index -= 1) {
      const message = folder.messages[index];
      if (!message?.flags.has("\\Deleted")) continue;
      if (
        uidRanges &&
        !uidRanges.some(
          ([from, to]) =>
            message.uid >= from &&
            message.uid <= (to === -1 ? Number.MAX_SAFE_INTEGER : to),
        )
      )
        continue;
      folder.messages.splice(index, 1);
      out = `* ${index + 1} EXPUNGE\r\n${out}`;
    }
    folder.highestModseq += 1;
    this.write(`${out}${tag} OK done\r\n`);
  }

  private search(tag: string, args: Token[], byUid: boolean) {
    const folder = this.selected;
    if (!folder) {
      this.write(`${tag} NO No folder selected\r\n`);
      return;
    }
    let list = args;
    if (list[0]?.type === "atom" && list[0].value.toUpperCase() === "CHARSET")
      list = list.slice(2);
    const nonAscii = JSON.stringify(args)
      .split("")
      .some((c) => c.charCodeAt(0) > 127);
    if (nonAscii && this.server.switches.noUtf8Search) {
      this.write(`${tag} NO [BADCHARSET (US-ASCII)] Unsupported charset\r\n`);
      return;
    }
    const matches =
      this.fault === "empty"
        ? []
        : folder.messages.filter((message, index) =>
            matchesSearch(message, index + 1, list, folder),
          );
    this.write(
      `* SEARCH${matches.map((m) => ` ${byUid ? m.uid : folder.messages.indexOf(m) + 1}`).join("")}\r\n${tag} OK done\r\n`,
    );
  }
}

function readCommandOf(command: string): FakeReadCommand | null {
  if (command === "SEARCH" || command === "STATUS" || command === "FETCH")
    return command;
  if (command === "SELECT" || command === "EXAMINE") return "SELECT";
  if (command === "LIST" || command === "LSUB") return "LIST";
  return null;
}

function itemKey(token: Token): string {
  if (token.type === "atom") {
    const upper = token.value.toUpperCase();
    return upper.startsWith("BODY")
      ? token.value
          .replace(/^body/i, "BODY")
          .replace(/^BODY\.peek/i, "BODY.PEEK")
      : upper;
  }
  return tokenValue(token).toUpperCase();
}

function tokenValue(token: Token | undefined): string {
  if (!token) return "";
  if (token.type === "list") return token.value.map(tokenValue).join(" ");
  return token.value;
}

function quote(text: string) {
  return `"${text.replace(/["\\]/g, "\\$&")}"`;
}

function formatInternalDate(date: Date) {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getUTCDate())}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

function parseSet(set: string): Array<[number, number]> {
  return set.split(",").map((range) => {
    const [from, to] = range.split(":");
    const parse = (v: string | undefined) => (v === "*" ? -1 : Number(v));
    const start = parse(from);
    return [start, to === undefined ? start : parse(to)] as [number, number];
  });
}

function tokenize(input: string, literals: Buffer[]): Token[] {
  let position = 0;
  function parseList(): Token[] {
    const out: Token[] = [];
    while (position < input.length) {
      const char = input[position];
      if (char === " ") {
        position += 1;
      } else if (char === ")") {
        position += 1;
        return out;
      } else {
        out.push(parseToken());
      }
    }
    return out;
  }
  function parseToken(): Token {
    const char = input[position];
    if (char === "(") {
      position += 1;
      return { type: "list", value: parseList() };
    }
    if (char === '"') {
      position += 1;
      let value = "";
      while (position < input.length && input[position] !== '"') {
        if (input[position] === "\\") position += 1;
        value += input[position];
        position += 1;
      }
      position += 1;
      return { type: "string", value };
    }
    if (char === "\u0000") {
      const end = input.indexOf("\u0000", position + 1);
      const index = Number(input.slice(position + 1, end));
      position = end + 1;
      return {
        type: "string",
        value: (literals[index] ?? Buffer.alloc(0)).toString("binary"),
      };
    }
    let value = "";
    let depth = 0;
    while (position < input.length) {
      const c = input[position];
      if (c === "[") depth += 1;
      if (c === "]") depth -= 1;
      if (depth === 0 && (c === " " || c === ")" || c === "(")) break;
      value += c;
      position += 1;
    }
    return { type: "atom", value };
  }
  const tokens: Token[] = [];
  while (position < input.length) {
    if (input[position] === " ") position += 1;
    else tokens.push(parseToken());
  }
  return tokens;
}

function matchesSearch(
  message: FakeMessage,
  seq: number,
  tokens: Token[],
  folder: FakeFolder,
): boolean {
  const text = message.source.toString("utf8");
  const headerEnd = text.indexOf("\r\n\r\n");
  const header = headerEnd === -1 ? text : text.slice(0, headerEnd);
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token) break;
    if (token.type === "list") {
      if (!matchesSearch(message, seq, token.value, folder)) return false;
      continue;
    }
    const key = token.value.toUpperCase();
    const arg = () => {
      // Tokens arrive as binary strings; the words are UTF-8.
      const value = Buffer.from(tokenValue(tokens[i]), "binary").toString(
        "utf8",
      );
      i += 1;
      return value;
    };
    switch (key) {
      case "ALL":
        break;
      case "UNSEEN":
        if (message.flags.has("\\Seen")) return false;
        break;
      case "SEEN":
        if (!message.flags.has("\\Seen")) return false;
        break;
      case "FLAGGED":
        if (!message.flags.has("\\Flagged")) return false;
        break;
      case "UNFLAGGED":
        if (message.flags.has("\\Flagged")) return false;
        break;
      case "DELETED":
        if (!message.flags.has("\\Deleted")) return false;
        break;
      case "UNDELETED":
        if (message.flags.has("\\Deleted")) return false;
        break;
      case "NOT": {
        const inner = tokens[i];
        i += 1;
        if (inner && matchesSearch(message, seq, [inner], folder)) return false;
        break;
      }
      case "OR": {
        const a = tokens[i];
        const b = tokens[i + 1];
        i += 2;
        const hit =
          (a && matchesSearch(message, seq, [a], folder)) ||
          (b && matchesSearch(message, seq, [b], folder));
        if (!hit) return false;
        break;
      }
      case "FROM":
      case "TO":
      case "CC":
      case "SUBJECT": {
        const needle = arg().toLowerCase();
        const value = decodedHeader(header, key.toLowerCase()).toLowerCase();
        if (!value.includes(needle)) return false;
        break;
      }
      case "HEADER": {
        const name = arg();
        const needle = arg().toLowerCase();
        if (
          !decodedHeader(header, name.toLowerCase())
            .toLowerCase()
            .includes(needle)
        )
          return false;
        break;
      }
      case "TEXT":
      case "BODY": {
        const needle = arg().toLowerCase();
        const haystack =
          key === "TEXT" ? text : text.slice(headerEnd === -1 ? 0 : headerEnd);
        if (
          !haystack.toLowerCase().includes(needle) &&
          !decodedHeader(header, "subject").toLowerCase().includes(needle)
        )
          return false;
        break;
      }
      case "SINCE": {
        if (message.internalDate < new Date(arg())) return false;
        break;
      }
      case "BEFORE": {
        if (message.internalDate >= new Date(arg())) return false;
        break;
      }
      case "LARGER":
        if (!(message.source.length > Number(arg()))) return false;
        break;
      case "SMALLER":
        if (!(message.source.length < Number(arg()))) return false;
        break;
      case "UID": {
        // "*" is the highest UID in the folder, so "n:*" names that message
        // even when it is below n (RFC 3501 6.4.8).
        const ranges = parseSet(arg());
        const highest = Math.max(0, ...folder.messages.map((m) => m.uid));
        if (
          !ranges.some(([from, to]) => {
            const lo = from === -1 ? highest : from;
            const hi = to === -1 ? highest : to;
            return (
              message.uid >= Math.min(lo, hi) && message.uid <= Math.max(lo, hi)
            );
          })
        )
          return false;
        break;
      }
      case "HEADER-MESSAGE-ID":
        break;
      default: {
        // A bare sequence set such as "1:*".
        if (/^[\d:*,]+$/.test(token.value)) {
          const ranges = parseSet(token.value);
          const last = folder.messages.length;
          if (
            !ranges.some(
              ([from, to]) => seq >= from && seq <= (to === -1 ? last : to),
            )
          )
            return false;
        }
      }
    }
  }
  return true;
}

function decodedHeader(header: string, name: string) {
  const unfolded = header.replace(/\r\n[ \t]+/g, " ");
  const line = unfolded
    .split("\r\n")
    .find((l) => l.toLowerCase().startsWith(`${name}:`));
  if (!line) return "";
  const value = line.slice(name.length + 1).trim();
  return value.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (_m, charset: string, enc: string, data: string) => {
      try {
        const bytes =
          enc.toUpperCase() === "B"
            ? Buffer.from(data, "base64")
            : Buffer.from(
                data
                  .replace(/_/g, " ")
                  .replace(/=([0-9A-F]{2})/gi, (_x, h: string) =>
                    String.fromCharCode(Number.parseInt(h, 16)),
                  ),
                "latin1",
              );
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return data;
      }
    },
  );
}

// --- MIME helpers for BODYSTRUCTURE and sections ---------------------------------

type MimePart = {
  headers: string;
  body: Buffer;
  children: MimePart[];
};

function splitHeadBody(raw: Buffer): { head: string; body: Buffer } {
  const crlf = raw.indexOf("\r\n\r\n");
  if (crlf === -1)
    return { head: raw.toString("binary"), body: Buffer.alloc(0) };
  return {
    head: raw.subarray(0, crlf).toString("binary"),
    body: raw.subarray(crlf + 4),
  };
}

function headerValue(head: string, name: string) {
  const unfolded = head.replace(/\r\n[ \t]+/g, " ");
  const line = unfolded
    .split("\r\n")
    .find((l) => l.toLowerCase().startsWith(`${name}:`));
  return line ? line.slice(name.length + 1).trim() : "";
}

function parseMime(raw: Buffer): MimePart {
  const { head, body } = splitHeadBody(raw);
  const type = headerValue(head, "content-type");
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  const part: MimePart = { headers: head, body, children: [] };
  if (boundary && /^multipart\//i.test(type)) {
    const text = body.toString("binary");
    const delimiter = `--${boundary}`;
    const pieces = text.split(delimiter).slice(1);
    for (const piece of pieces) {
      if (piece.startsWith("--")) break;
      const trimmed = piece.replace(/^\r\n/, "").replace(/\r\n$/, "");
      part.children.push(parseMime(Buffer.from(trimmed, "binary")));
    }
  }
  return part;
}

function findPart(root: MimePart, section: string): MimePart | null {
  if (!section) return root;
  let current = root;
  for (const piece of section.split(".")) {
    const index = Number(piece);
    if (root.children.length === 0 && current === root && index === 1) continue;
    const child = current.children[index - 1];
    if (!child) return null;
    current = child;
  }
  return current;
}

function sectionData(source: Buffer, section: string): Buffer {
  const upper = section.toUpperCase();
  if (upper === "") return source;
  const { head, body } = splitHeadBody(source);
  if (upper === "HEADER") return Buffer.from(`${head}\r\n\r\n`, "binary");
  if (upper === "TEXT") return body;
  if (upper.startsWith("HEADER.FIELDS")) {
    const fields =
      /\(([^)]*)\)/
        .exec(section)?.[1]
        ?.toLowerCase()
        .split(/\s+/)
        .filter(Boolean) ?? [];
    const unfolded = head.replace(/\r\n([ \t])/g, "\r\n$1").split(/\r\n(?=\S)/);
    const kept = unfolded.filter((line) =>
      fields.includes(line.split(":")[0]?.toLowerCase() ?? ""),
    );
    return Buffer.from(`${kept.join("\r\n")}\r\n\r\n`, "binary");
  }
  const root = parseMime(source);
  const match = /^([\d.]+)(?:\.(MIME|HEADER|TEXT))?$/i.exec(section);
  if (!match) return Buffer.alloc(0);
  const part = findPart(root, match[1] ?? "");
  if (!part) return Buffer.alloc(0);
  if (match[2]?.toUpperCase() === "MIME")
    return Buffer.from(`${part.headers}\r\n\r\n`, "binary");
  return part.body;
}

function param(value: string, name: string) {
  const star = new RegExp(`${name}\\*=([^;]+)`, "i").exec(value);
  if (star?.[1]) {
    const m = /^([^']*)'[^']*'(.*)$/.exec(star[1].trim());
    if (m) {
      try {
        const bytes = Buffer.from(
          decodeURIComponent(m[2] ?? "")
            .split("")
            .map((c) => c.charCodeAt(0)),
        );
        return {
          value: new TextDecoder(m[1] || "utf-8").decode(bytes),
          extended: true,
          raw: star[1].trim(),
        };
      } catch {
        // fall through
      }
    }
  }
  const plain = new RegExp(`${name}="?([^";]*)"?`, "i").exec(value);
  return plain
    ? { value: plain[1] ?? "", extended: false, raw: plain[1] ?? "" }
    : null;
}

function nstring(value: string | null | undefined) {
  return value ? quote(value) : "NIL";
}

function structureOf(part: MimePart): string {
  const type =
    headerValue(part.headers, "content-type") || "text/plain; charset=us-ascii";
  const [mime = "text/plain"] = type.split(";");
  const [major = "text", minor = "plain"] = mime.trim().split("/");
  if (part.children.length > 0) {
    return `(${part.children.map(structureOf).join("")} ${quote(minor.toUpperCase())})`;
  }
  const params: string[] = [];
  const charset = param(type, "charset");
  if (charset) params.push(quote("CHARSET"), quote(charset.value));
  const name = param(type, "name");
  if (name) params.push(quote("NAME"), quote(name.value));
  const encoding =
    headerValue(part.headers, "content-transfer-encoding") || "7bit";
  const id = headerValue(part.headers, "content-id");
  const disposition = headerValue(part.headers, "content-disposition");
  let dispositionText = "NIL";
  if (disposition) {
    const kind =
      disposition.split(";")[0]?.trim().toUpperCase() ?? "ATTACHMENT";
    const filename = param(disposition, "filename");
    const dispositionParams = filename
      ? filename.extended
        ? ` (${quote("FILENAME*")} ${quote(filename.raw)})`
        : ` (${quote("FILENAME")} ${quote(filename.value)})`
      : "";
    dispositionText = `(${quote(kind)}${dispositionParams || " NIL"})`;
  }
  const lines =
    major.toLowerCase() === "text"
      ? ` ${part.body.toString("binary").split("\n").length}`
      : "";
  return `(${quote(major.toUpperCase())} ${quote(minor.toUpperCase())} ${params.length ? `(${params.join(" ")})` : "NIL"} ${nstring(id)} NIL ${quote(encoding.toUpperCase())} ${part.body.length}${lines} NIL ${dispositionText} NIL)`;
}

function bodyStructure(source: Buffer) {
  return structureOf(parseMime(source));
}

// --- modified UTF-7 (RFC 3501 5.1.3) ----------------------------------------------

export function encodeUtf7(name: string) {
  let out = "";
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    const bytes = Buffer.alloc(buffer.length * 2);
    for (let i = 0; i < buffer.length; i += 1)
      bytes.writeUInt16BE(buffer.charCodeAt(i), i * 2);
    out += `&${bytes.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`;
    buffer = "";
  };
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += char === "&" ? "&-" : char;
    } else {
      buffer += char;
    }
  }
  flush();
  return out;
}

export function decodeUtf7(name: string) {
  return name.replace(/&([^-]*)-/g, (_m, encoded: string) => {
    if (encoded === "") return "&";
    const bytes = Buffer.from(encoded.replace(/,/g, "/"), "base64");
    let text = "";
    for (let i = 0; i + 1 < bytes.length; i += 2)
      text += String.fromCharCode(bytes.readUInt16BE(i));
    return text;
  });
}
