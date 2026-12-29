type Mail = {
  id: string;
  threadId: string;
  internalDate: number;
  labelIds: string[];
  historyId: number;
  subject: string;
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  // Extra headers, by name.
  headers?: Record<string, string>;
  attachments: { name: string; inline?: boolean; mime?: string }[];
  // Planted: never to be asked for, stored, sent or logged.
  bodyText: string;
  snippet: string;
  html?: string;
};

type Change = { id: number; kind: "added" | "deleted" | "label"; mail: string };

// A made-up Gmail mailbox with just the calls the engine mail reader makes.
export class FakeMailbox {
  mails = new Map<string, Mail>();
  changes: Change[] = [];
  counter = 1000;
  historyFloor = 0;
  calls: { name: string; params: any }[] = [];
  // Called before every request; may throw to stop the run there.
  beforeCall: ((name: string, count: number) => Promise<void> | void) | null =
    null;
  userLabels = [{ id: "Label_1", name: "clients", type: "user" }];

  add(partial: Partial<Mail> & { id: string }) {
    const mail: Mail = {
      threadId: `t-${partial.id}`,
      internalDate: Date.parse("2026-12-01T10:00:00Z"),
      labelIds: ["INBOX"],
      subject: `Subject ${partial.id}`,
      from: "Sender <sender@example.invalid>",
      to: "me@example.invalid",
      attachments: [],
      bodyText: "BODYWORD",
      snippet: "SNIPPETWORD",
      ...partial,
      historyId: ++this.counter,
    };
    this.mails.set(mail.id, mail);
    this.changes.push({ id: this.counter, kind: "added", mail: mail.id });
    return mail;
  }

  setLabels(id: string, labelIds: string[]) {
    const mail = this.mails.get(id)!;
    mail.labelIds = labelIds;
    mail.historyId = ++this.counter;
    this.changes.push({ id: this.counter, kind: "label", mail: id });
  }

  remove(id: string) {
    this.mails.delete(id);
    this.changes.push({ id: ++this.counter, kind: "deleted", mail: id });
  }

  kept() {
    return [...this.mails.values()].filter(
      (m) => !m.labelIds.some((l) => ["SPAM", "TRASH", "DRAFT"].includes(l)),
    );
  }

  count(name: string) {
    return this.calls.filter((c) => c.name === name).length;
  }

  gmail = {
    users: {
      getProfile: (params: unknown) =>
        this.call("getProfile", params, async () => ({
          data: { historyId: String(this.counter) },
        })),
      labels: {
        list: (params: unknown) =>
          this.call("labels.list", params, async () => ({
            data: { labels: this.userLabels },
          })),
      },
      messages: {
        list: (params: any) =>
          this.call("list", params, async () => {
            const wanted = (params.labelIds ?? []) as string[];
            const noSent = String(params.q ?? "").includes("-in:sent");
            const sorted = this.kept()
              .filter((m) => wanted.every((l) => m.labelIds.includes(l)))
              .filter((m) => !noSent || !m.labelIds.includes("SENT"))
              .sort(
                (a, b) =>
                  b.internalDate - a.internalDate || (a.id < b.id ? 1 : -1),
              );
            const start = params.pageToken
              ? Number(String(params.pageToken).slice(1))
              : 0;
            const end = start + params.maxResults;
            return {
              data: {
                messages: sorted.slice(start, end).map((m) => ({ id: m.id })),
                nextPageToken: end < sorted.length ? `p${end}` : undefined,
              },
            };
          }),
        get: (params: any) =>
          this.call("get", params, async () => {
            const mail = this.mails.get(params.id);
            if (!mail) throw Object.assign(new Error("gone"), { code: 404 });
            return { data: this.render(mail, Boolean(params.fields)) };
          }),
        attachments: {
          get: (params: any) =>
            this.call("attachments.get", params, async () => ({
              data: {
                data: b64(`ATTACHMENTBYTES-${params.messageId}-${params.id}`),
              },
            })),
        },
      },
      threads: {
        get: (params: any) =>
          this.call("threads.get", params, async () => ({
            data: {
              id: params.id,
              messages: [...this.mails.values()]
                .filter((m) => m.threadId === params.id)
                .map((m) => ({ id: m.id, labelIds: m.labelIds })),
            },
          })),
      },
      history: {
        list: (params: any) =>
          this.call("history", params, async () => {
            const from = Number(params.startHistoryId);
            if (from < this.historyFloor)
              throw Object.assign(new Error("too old"), { code: 404 });
            const all = this.changes.filter((c) => c.id > from);
            const start = params.pageToken
              ? Number(String(params.pageToken).slice(1))
              : 0;
            const end = start + params.maxResults;
            const history = all.slice(start, end).map((c) => {
              const ref = [
                { message: { id: c.mail, threadId: `t-${c.mail}` } },
              ];
              return {
                id: String(c.id),
                ...(c.kind === "added" ? { messagesAdded: ref } : {}),
                ...(c.kind === "deleted" ? { messagesDeleted: ref } : {}),
                ...(c.kind === "label" ? { labelsAdded: ref } : {}),
              };
            });
            return {
              data: {
                history,
                historyId: String(this.counter),
                nextPageToken: end < all.length ? `p${end}` : undefined,
              },
            };
          }),
      },
    },
  } as never;

  private async call<T>(name: string, params: any, run: () => Promise<T>) {
    this.calls.push({ name, params });
    await this.beforeCall?.(name, this.count(name));
    return await run();
  }

  // Like Gmail with a `fields` list: no snippet, no part data, no raw.
  private render(mail: Mail, masked: boolean) {
    const parts = mail.attachments.map((a, i) => ({
      partId: String(i + 1),
      mimeType: a.mime ?? (a.inline ? "image/png" : "application/pdf"),
      filename: a.name,
      headers: a.inline
        ? [
            { name: "Content-Disposition", value: "inline" },
            { name: "Content-ID", value: "<x>" },
          ]
        : [
            {
              name: "Content-Disposition",
              value: `attachment; filename="${a.name}"`,
            },
          ],
      body: {
        size: 1234,
        attachmentId: `att-${i}`,
        ...(masked ? {} : {}),
      },
    }));
    const headers = [
      { name: "Subject", value: mail.subject },
      { name: "From", value: mail.from },
      { name: "To", value: mail.to },
      ...(mail.cc ? [{ name: "Cc", value: mail.cc }] : []),
      { name: "Bcc", value: mail.bcc ?? "hidden@example.invalid" },
      { name: "Message-ID", value: `<${mail.id}@example.invalid>` },
      ...Object.entries(mail.headers ?? {}).map(([name, value]) => ({
        name,
        value,
      })),
    ];
    return {
      id: mail.id,
      threadId: mail.threadId,
      historyId: String(mail.historyId),
      internalDate: String(mail.internalDate),
      labelIds: mail.labelIds,
      sizeEstimate: 4000,
      ...(masked ? {} : { snippet: mail.snippet }),
      payload: {
        mimeType: "multipart/mixed",
        headers,
        body: { size: 0 },
        parts: [
          {
            mimeType: "text/plain",
            body: {
              size: 10,
              ...(masked ? {} : { data: b64(mail.bodyText) }),
            },
          },
          ...(mail.html && !masked
            ? [
                {
                  mimeType: "text/html",
                  body: { size: 10, data: b64(mail.html) },
                },
              ]
            : []),
          ...parts,
        ],
      },
    };
  }
}

function b64(text: string) {
  return Buffer.from(text).toString("base64url");
}
