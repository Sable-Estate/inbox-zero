import { FakeOutlook } from "@/__tests__/helpers/outlook-fake";

type Builder = Record<string, unknown>;

// A made-up Outlook mailbox that also answers what the project copy asks for:
// one message with its body, the attachments of a message, and the bytes of an
// attachment. Everything else goes to the reader's strict fake.
export class ProjectOutlook extends FakeOutlook {
  // Content-ID of an inline picture, by attachment id.
  contentIds = new Map<string, string>();
  bytes = new Map<string, Buffer>();
  asked: string[] = [];

  constructor() {
    super();
    const strict = this.client as unknown as {
      getClient: () => { api: (url: string) => Builder };
    };
    this.client = {
      getClient: () => ({
        api: (url: string) => this.wrap(strict.getClient().api(url), url),
      }),
    } as never;
  }

  private wrap(inner: Builder, url: string) {
    const params: Record<string, string> = {};
    let raw = false;
    const proxy: Builder = new Proxy(inner, {
      get: (target, key: string) => {
        if (key === "responseType")
          return () => {
            raw = true;
            return proxy;
          };
        if (key === "get")
          return async () =>
            (await this.answer(url.split("?")[0]!, params, raw)) ??
            (target.get as () => Promise<unknown>)();
        const member = target[key];
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => {
          if (["select", "expand", "filter", "top"].includes(key))
            params[`$${key}`] = String(args[0]);
          const result = (member as (...a: unknown[]) => unknown).apply(
            target,
            args,
          );
          return result === target ? proxy : result;
        };
      },
    });
    return proxy;
  }

  private async answer(
    path: string,
    params: Record<string, string>,
    raw: boolean,
  ) {
    this.asked.push(`${path} ${params.$select ?? ""}`);
    const value =
      /^\/me\/messages\/([^/]+)\/attachments\/([^/]+)\/\$value$/.exec(path);
    if (value && raw) {
      const data = this.bytes.get(decodeURIComponent(value[2]!));
      if (!data) return;
      return new Response(new Uint8Array(data));
    }
    const one = /^\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
    if (one) {
      const data = this.bytes.get(decodeURIComponent(one[2]!));
      if (!data) return;
      return { contentBytes: data.toString("base64"), size: data.length };
    }
    const message = /^\/me\/messages\/([^/]+)$/.exec(path);
    if (message && (params.$select ?? "").includes("body")) {
      // Graph rejects the whole attachment query when contentId is selected
      // without the type cast, since only file attachments have it.
      for (const field of (params.$expand ?? "").matchAll(
        /(?:^|[,(;])((?:[\w.]+\/)?contentId)/g,
      ))
        if (!field[1]!.startsWith("microsoft.graph.fileAttachment/"))
          throw Object.assign(
            new Error("Could not find a property named contentId"),
            {
              statusCode: 400,
            },
          );
      const mail = this.mails.get(decodeURIComponent(message[1]!));
      if (!mail)
        throw Object.assign(new Error("not found"), {
          statusCode: 404,
          code: "ErrorItemNotFound",
        });
      const person = (a: string) => ({
        emailAddress: { address: a, name: a.split("@")[0] },
      });
      return {
        id: mail.id,
        conversationId: mail.conversationId,
        subject: mail.subject,
        from: { emailAddress: mail.from },
        toRecipients: mail.to.map(person),
        ccRecipients: mail.cc.map(person),
        receivedDateTime: `${new Date(mail.received).toISOString().slice(0, 19)}Z`,
        changeKey: mail.changeKey,
        isDraft: mail.isDraft,
        parentFolderId: mail.parentFolderId,
        body: {
          contentType: mail.body.startsWith("<") ? "html" : "text",
          content: mail.body,
        },
        attachments: mail.attachments.map((a) => ({
          ...a,
          contentId: this.contentIds.get(a.id) ?? null,
        })),
      };
    }
    if (
      path === "/me/messages" &&
      (params.$filter ?? "").startsWith("conversationId")
    ) {
      const id = /conversationId eq '(.*)'/.exec(params.$filter!)?.[1];
      return {
        value: [...this.mails.values()]
          .filter((m) => m.conversationId === id)
          .map((m) => ({
            id: m.id,
            isDraft: m.isDraft,
            parentFolderId: m.parentFolderId,
          })),
      };
    }
    return;
  }
}
