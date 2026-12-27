export type FakeOutlookMail = {
  id: string;
  conversationId: string;
  subject: string;
  from: { name: string; address: string };
  to: string[];
  cc: string[];
  bcc?: string[];
  // Extra headers, by name.
  headers?: Record<string, string>;
  received: number;
  modified: number;
  changeKey: string;
  isDraft: boolean;
  categories: string[];
  parentFolderId: string;
  attachments: {
    id: string;
    name: string;
    contentType: string;
    size: number;
    isInline: boolean;
  }[];
  inReplyTo?: string;
  references?: string;
  // Planted: never to be asked for, stored, sent or logged.
  body: string;
  bodyPreview: string;
  contentBytes: string;
};

type Folder = { id: string; parentFolderId: string; displayName: string };

const MESSAGE_FIELDS = new Set([
  "id",
  "conversationId",
  "internetMessageId",
  "subject",
  "from",
  "toRecipients",
  "ccRecipients",
  "bccRecipients",
  "receivedDateTime",
  "lastModifiedDateTime",
  "changeKey",
  "isDraft",
  "categories",
  "parentFolderId",
  "internetMessageHeaders",
]);
const WELL_KNOWN = [
  "inbox",
  "sentitems",
  "drafts",
  "archive",
  "deleteditems",
  "junkemail",
];

// A made-up Outlook mailbox with just the Graph requests the engine mail
// reader makes. Any other request is refused: an unknown field in $select, a
// $filter that does not start with the $orderby property, a missing
// Prefer: IdType="ImmutableId".
export class FakeOutlook {
  mails = new Map<string, FakeOutlookMail>();
  folders = new Map<string, Folder>();
  calls: { url: string; params: Record<string, string> }[] = [];
  now = Date.parse("2026-12-01T00:00:00Z");
  // "good" follows; "other-host" gives a link the reader must refuse;
  // "server-400" gives a link Graph itself then refuses.
  // Missing from every list but still there when asked for alone.
  hidden = new Set<string>();
  // Pages shorter than $top, still with a link, as Graph may give.
  pageLimit: number | null = null;
  withholdHeaders = false;
  // Messages that come without headers while the others have them.
  withheld = new Set<string>();
  // The 404 of a mailbox that cannot be read, not of a missing message.
  mailboxGone = false;
  notFoundCode = "ErrorItemNotFound";
  linkMode: "good" | "other-host" | "server-400" = "good";
  // Called before every request; may throw to stop the run there.
  beforeCall: ((call: { url: string; count: number }) => void) | null = null;
  // Fails the matching request this many times.
  failures: {
    match: (url: string, params: Record<string, string>) => boolean;
    status: number;
    times: number;
  }[] = [];
  private readonly tokens = new Map<string, Record<string, string>>();
  private counter = 0;

  constructor() {
    for (const name of WELL_KNOWN)
      this.folders.set(name, {
        id: `F-${name}`,
        parentFolderId: "F-root",
        displayName: name,
      });
  }

  folderId(name: string) {
    return `F-${name}`;
  }

  addFolder(id: string, displayName: string, parent: string) {
    this.folders.set(id, { id, parentFolderId: parent, displayName });
  }

  moveFolder(id: string, parent: string) {
    this.folders.get(id)!.parentFolderId = parent;
  }

  add(partial: Partial<FakeOutlookMail> & { id: string }) {
    const mail: FakeOutlookMail = {
      conversationId: `c-${partial.id}`,
      subject: `Subject ${partial.id}`,
      from: { name: "Sender", address: "sender@example.invalid" },
      to: ["me@example.invalid"],
      cc: [],
      received: Date.parse("2026-12-01T10:00:00Z"),
      modified: this.now,
      changeKey: `ck${++this.counter}`,
      isDraft: false,
      categories: [],
      parentFolderId: this.folderId("inbox"),
      attachments: [],
      body: "BODYWORD",
      bodyPreview: "PREVIEWWORD",
      contentBytes: "ATTACHMENTWORD",
      ...partial,
    };
    this.mails.set(mail.id, mail);
    return mail;
  }

  change(id: string, patch: Partial<FakeOutlookMail>) {
    const mail = this.mails.get(id)!;
    Object.assign(mail, patch, {
      modified: this.now,
      changeKey: `ck${++this.counter}`,
    });
  }

  move(id: string, folder: string) {
    this.change(id, { parentFolderId: this.folderId(folder) });
  }

  remove(id: string) {
    this.mails.delete(id);
  }

  count(prefix: string) {
    return this.calls.filter((c) => c.url.startsWith(prefix)).length;
  }

  // The mails the engine should hold: not a draft, not in or below a kept-out folder.
  kept() {
    return [...this.mails.values()].filter(
      (m) => !m.isDraft && !this.isKeptOut(m.parentFolderId),
    );
  }

  isKeptOut(folderId: string) {
    const out = ["drafts", "deleteditems", "junkemail"].map((n) =>
      this.folderId(n),
    );
    for (let id: string | undefined = folderId, n = 0; id && n < 50; n++) {
      if (out.includes(id)) return true;
      id = this.folders.get(id)?.parentFolderId;
    }
    return false;
  }

  client = {
    getClient: () => ({ api: (url: string) => new FakeRequest(this, url) }),
  } as never;

  // Called by a request when it runs.
  run(
    url: string,
    params: Record<string, string>,
    headers: Record<string, string>,
  ) {
    this.calls.push({ url, params });
    this.beforeCall?.({ url, count: this.calls.length });
    const failure = this.failures.find(
      (f) => f.times > 0 && f.match(url, params),
    );
    if (failure) {
      failure.times--;
      throw Object.assign(new Error(`failure ${failure.status}`), {
        statusCode: failure.status,
      });
    }
    if (!/IdType="ImmutableId"/.test(headers.Prefer ?? ""))
      throw new Error("FakeOutlook: Prefer IdType ImmutableId is missing");
    const link = this.parseLink(url);
    if (link && "value" in (link as object)) return link;
    if (link) return this.listMessages(link.params, link.skip);
    const path = url.split("?")[0]!;
    const wellKnown = /^\/me\/mailFolders\/(\w+)$/.exec(path);
    if (wellKnown && WELL_KNOWN.includes(wellKnown[1]!))
      return { id: this.folderId(wellKnown[1]!) };
    if (path === "/me/mailFolders") return this.listFolders(undefined, params);
    const children = /^\/me\/mailFolders\/([^/]+)\/childFolders$/.exec(path);
    if (children)
      return this.listFolders(decodeURIComponent(children[1]!), params);
    const one = /^\/me\/messages\/([^/]+)$/.exec(path);
    if (one) {
      const mail = this.mails.get(decodeURIComponent(one[1]!));
      if (this.mailboxGone)
        throw Object.assign(new Error("mailbox"), {
          statusCode: 404,
          code: "MailboxNotEnabledForRESTAPI",
        });
      if (!mail)
        throw Object.assign(new Error("not found"), {
          statusCode: 404,
          code: this.notFoundCode,
        });
      return this.render(mail, params);
    }
    if (path === "/me/mailFolders/sentitems/messages")
      return this.listSent(params, Number(params.$skip ?? 0));
    if (path === "/me/messages")
      return this.listMessages(params, Number(params.$skip ?? 0));
    throw new Error(`FakeOutlook: refused request ${url}`);
  }

  // The ids of the sent folder, a page at a time.
  private listSent(params: Record<string, string>, skip: number) {
    const sent = this.folderId("sentitems");
    const found = [...this.mails.values()]
      .filter((m) => m.parentFolderId === sent && !this.hidden.has(m.id))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const top = Number(params.$top);
    if (!(top > 0)) throw new Error("FakeOutlook: $top is missing");
    if ((params.$select ?? "") !== "id")
      throw new Error("FakeOutlook: the sent list selects the id only");
    const result: Record<string, unknown> = {
      value: found.slice(skip, skip + top).map((m) => ({ id: m.id })),
    };
    if (skip + top < found.length) {
      result["@odata.nextLink"] =
        `https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages?$skip=${skip + top}&$top=${top}&$select=id`;
    }
    return result;
  }

  private parseLink(url: string) {
    if (!/^https?:\/\//.test(url)) return null;
    if (
      url.startsWith(
        "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages",
      )
    ) {
      const u = new URL(url);
      return this.listSent(
        { $top: u.searchParams.get("$top") ?? "", $select: "id" },
        Number(u.searchParams.get("$skip") ?? 0),
      ) as never;
    }
    if (!url.startsWith("https://graph.microsoft.com/v1.0/me/messages")) {
      throw new Error(`FakeOutlook: refused link ${url}`);
    }
    const token = new URL(url).searchParams.get("$skiptoken");
    const known = token ? this.tokens.get(token) : undefined;
    if (!known) throw Object.assign(new Error("bad link"), { statusCode: 400 });
    return {
      params: known,
      skip: Number(new URL(url).searchParams.get("$skip") ?? 0),
    };
  }

  private listFolders(
    parent: string | undefined,
    params: Record<string, string>,
  ) {
    const all = [...this.folders.values()].filter((f) =>
      parent ? f.parentFolderId === parent : f.parentFolderId === "F-root",
    );
    const top = Number(params.$top ?? 10);
    return {
      value: all.slice(0, top).map((f) => ({
        id: f.id,
        parentFolderId: f.parentFolderId,
        displayName: f.displayName,
        childFolderCount: [...this.folders.values()].filter(
          (c) => c.parentFolderId === f.id,
        ).length,
        isHidden: false,
      })),
    };
  }

  private listMessages(params: Record<string, string>, skip: number) {
    const select = (params.$select ?? "").split(",").filter(Boolean);
    for (const field of select)
      if (!MESSAGE_FIELDS.has(field))
        throw new Error(
          `FakeOutlook: field ${field} is not allowed in $select`,
        );
    const orderby = /^(receivedDateTime|lastModifiedDateTime) (asc|desc)$/.exec(
      params.$orderby ?? "",
    );
    if (!orderby)
      throw new Error("FakeOutlook: $orderby is missing or unknown");
    const prop = orderby[1] as "receivedDateTime" | "lastModifiedDateTime";
    const conditions = (params.$filter ?? "").split(" and ").map((part) => {
      const m =
        /^(receivedDateTime|lastModifiedDateTime) (ge|lt) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/.exec(
          part,
        );
      if (!m) throw new Error(`FakeOutlook: refused $filter ${part}`);
      return { prop: m[1]!, op: m[2]!, at: Date.parse(m[3]!) };
    });
    if (conditions[0]?.prop !== prop)
      throw new Error(
        "FakeOutlook: $filter must start with the $orderby property",
      );
    const time = (m: FakeOutlookMail, p: string) =>
      Math.floor((p === "receivedDateTime" ? m.received : m.modified) / 1000) *
      1000;
    const sign = orderby[2] === "asc" ? 1 : -1;
    const found = [...this.mails.values()]
      .filter((m) => !this.hidden.has(m.id))
      .filter((m) =>
        conditions.every((c) =>
          c.op === "ge" ? time(m, c.prop) >= c.at : time(m, c.prop) < c.at,
        ),
      )
      .sort(
        (a, b) =>
          sign * (time(a, prop) - time(b, prop)) || (a.id < b.id ? -1 : 1),
      );
    const asked = Number(params.$top);
    if (!(asked > 0)) throw new Error("FakeOutlook: $top is missing");
    const top = this.pageLimit ? Math.min(asked, this.pageLimit) : asked;
    const slice = found.slice(skip, skip + top);
    const result: Record<string, unknown> = {
      value: slice.map((m) => this.render(m, params)),
    };
    if (skip + top < found.length && this.linkMode !== undefined) {
      const token = `t${this.tokens.size + 1}`;
      this.tokens.set(token, params);
      const host =
        this.linkMode === "other-host" ? "evil.example" : "graph.microsoft.com";
      const base =
        this.linkMode === "server-400"
          ? "/v1.0/me/messages"
          : "/v1.0/me/messages";
      if (this.linkMode === "server-400") this.tokens.delete(token);
      result["@odata.nextLink"] =
        `https://${host}${base}?$skiptoken=${token}&$skip=${skip + top}`;
    }
    return result;
  }

  private render(mail: FakeOutlookMail, params: Record<string, string>) {
    const select = (params.$select ?? "").split(",").filter(Boolean);
    for (const field of select)
      if (!MESSAGE_FIELDS.has(field))
        throw new Error(
          `FakeOutlook: field ${field} is not allowed in $select`,
        );
    const seconds = (ms: number) =>
      `${new Date(ms).toISOString().slice(0, 19)}Z`;
    const person = (a: string) => ({
      emailAddress: { address: a, name: a.split("@")[0] },
    });
    const all: Record<string, unknown> = {
      id: mail.id,
      conversationId: mail.conversationId,
      internetMessageId: `<${mail.id}@example.invalid>`,
      subject: mail.subject,
      from: {
        emailAddress: { address: mail.from.address, name: mail.from.name },
      },
      toRecipients: mail.to.map(person),
      ccRecipients: mail.cc.map(person),
      bccRecipients: (mail.bcc ?? []).map(person),
      receivedDateTime: seconds(mail.received),
      lastModifiedDateTime: seconds(mail.modified),
      changeKey: mail.changeKey,
      isDraft: mail.isDraft,
      categories: mail.categories,
      parentFolderId: mail.parentFolderId,
      // Every real message has some headers; Graph leaves them out when asked
      // to, here by withholdHeaders.
      internetMessageHeaders:
        this.withholdHeaders || this.withheld.has(mail.id)
          ? undefined
          : Object.entries({
              "Message-ID": `<${mail.id}@mail.invalid>`,
              ...mail.headers,
            }).map(([name, value]) => ({ name, value })),
    };
    const out: Record<string, unknown> = {};
    for (const field of select.length > 0 ? select : [...MESSAGE_FIELDS])
      out[field] = all[field];
    for (const part of splitTopLevel(params.$expand ?? "")) {
      if (part.startsWith("attachments(")) {
        const fields = /\$select=([\w,]+)/.exec(part)?.[1]?.split(",") ?? [];
        for (const f of fields)
          if (!["id", "name", "contentType", "size", "isInline"].includes(f))
            throw new Error(
              `FakeOutlook: attachment field ${f} is not allowed`,
            );
        out.attachments = mail.attachments.map((a) =>
          Object.fromEntries(
            fields.map((f) => [f, (a as Record<string, unknown>)[f]]),
          ),
        );
      } else if (part.startsWith("singleValueExtendedProperties(")) {
        const wanted = [...part.matchAll(/id eq '([^']+)'/g)].map((m) => m[1]!);
        const known: Record<string, string | undefined> = {
          "String 0x1042": mail.inReplyTo,
          "String 0x1039": mail.references,
          "Integer 0x0E08": "4000",
        };
        for (const id of wanted)
          if (!(id in known))
            throw new Error(`FakeOutlook: property ${id} is not allowed`);
        out.singleValueExtendedProperties = wanted
          .filter((id) => known[id] !== undefined)
          .map((id) => ({
            id: id.replace("0x0E08", "0xe08"),
            value: known[id],
          }));
      } else throw new Error(`FakeOutlook: refused $expand ${part}`);
    }
    return out;
  }
}

class FakeRequest {
  private readonly params: Record<string, string> = {};
  private readonly headers: Record<string, string> = {};
  private readonly fake: FakeOutlook;
  private readonly url: string;
  constructor(fake: FakeOutlook, url: string) {
    this.fake = fake;
    this.url = url;
    const [path, query] = url.split("?");
    this.path = path!;
    if (query)
      for (const [k, v] of new URLSearchParams(query)) this.params[k] = v;
  }
  private readonly path: string;
  header(name: string, value: string) {
    this.headers[name] = value;
    return this;
  }
  select(value: string) {
    this.params.$select = value;
    return this;
  }
  expand(value: string) {
    this.params.$expand = value;
    return this;
  }
  filter(value: string) {
    this.params.$filter = value;
    return this;
  }
  orderby(value: string) {
    this.params.$orderby = value;
    return this;
  }
  top(value: number) {
    this.params.$top = String(value);
    return this;
  }
  skip(value: number) {
    this.params.$skip = String(value);
    return this;
  }
  query(value: Record<string, string>) {
    Object.assign(this.params, value);
    return this;
  }
  options() {
    return this;
  }
  middlewareOptions() {
    return this;
  }
  async get() {
    return this.fake.run(
      /^https?:/.test(this.url) ? this.url : this.path,
      this.params,
      this.headers,
    );
  }
}

function splitTopLevel(value: string) {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  if (current) parts.push(current);
  return parts;
}
