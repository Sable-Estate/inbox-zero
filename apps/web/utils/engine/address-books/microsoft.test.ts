import { describe, expect, it, vi } from "vitest";

vi.mock("@/utils/email/local-mail-sync-budget", () => ({
  LocalMailSyncPausedError: class extends Error {},
  withLocalMailSyncBudget: (
    _input: unknown,
    run: (s: AbortSignal) => unknown,
  ) => run(new AbortController().signal),
}));

import {
  classifyGraphBookError,
  isAllowedDeltaLink,
  microsoftBookSource,
} from "@/utils/engine/address-books/microsoft";

type Call = { path: string; select?: string; headers: Record<string, string> };

function client(answers: Record<string, unknown | (() => never)>) {
  const calls: Call[] = [];
  const api = (path: string) => {
    const call: Call = { path, headers: {} };
    calls.push(call);
    const chain = {
      header: (k: string, v: string) => {
        call.headers[k] = v;
        return chain;
      },
      select: (v: string) => {
        call.select = v;
        return chain;
      },
      top: () => chain,
      options: () => chain,
      middlewareOptions: () => chain,
      get: async () => {
        const key = Object.keys(answers).find((k) => path.startsWith(k));
        const answer = key ? answers[key] : undefined;
        if (typeof answer === "function") return (answer as () => never)();
        return answer ?? {};
      },
    };
    return chain;
  };
  return { calls, client: { getClient: () => ({ api }) } as never };
}

const base =
  "https://graph.microsoft.com/v1.0/me/contactFolders/F1/contacts/delta";

describe("Microsoft book source", () => {
  it("follows links to the delta of its own folder on Graph only", () => {
    expect(isAllowedDeltaLink(`${base}?$skiptoken=abc`, "F1")).toBe(true);
    expect(isAllowedDeltaLink(`${base}?$deltatoken=abc`, "F1")).toBe(true);
    expect(isAllowedDeltaLink(base, "F2")).toBe(false);
    expect(
      isAllowedDeltaLink(
        base.replace("graph.microsoft.com", "evil.example"),
        "F1",
      ),
    ).toBe(false);
    expect(isAllowedDeltaLink(base.replace("https", "http"), "F1")).toBe(false);
    expect(
      isAllowedDeltaLink(
        base.replace("graph.microsoft.com", "graph.microsoft.com:8443"),
        "F1",
      ),
    ).toBe(false);
    expect(
      isAllowedDeltaLink(
        base.replace("graph.microsoft.com", "u:p@graph.microsoft.com"),
        "F1",
      ),
    ).toBe(false);
    expect(
      isAllowedDeltaLink("https://graph.microsoft.com/v1.0/me/messages", "F1"),
    ).toBe(false);
  });

  it("selects name, addresses and web page only; delta removals go in a change run", async () => {
    const { client: c, calls } = client({
      "/me/contactFolders/F1/contacts/delta": {
        value: [
          {
            id: "A",
            displayName: "Made Up",
            emailAddresses: [{ address: "a@example.invalid" }],
            businessHomePage: "https://www.linkedin.com/in/Made-Up/",
          },
          { id: "B", "@removed": { reason: "deleted" } },
        ],
        "@odata.deltaLink": `${base}?$deltatoken=t`,
      },
    });
    const source = microsoftBookSource({
      client: c,
      emailAccountId: "e",
      grantedScope: "Contacts.Read User.Read",
    });
    const page = await source.readPage({
      book: { book: "folder:F1", kind: "saved" },
      mode: "changes",
      syncToken: null,
      cursor: null,
    });
    expect(calls[0].select).toBe("displayName,emailAddresses,businessHomePage");
    expect(page.entries).toEqual([
      {
        entry_id: "A",
        name: "Made Up",
        addresses: ["a@example.invalid"],
        linkedin: "https://www.linkedin.com/in/made-up",
      },
    ]);
    expect(page.removed).toEqual(["B"]);
    expect(page.token).toBe(`${base}?$deltatoken=t`);
    expect(page.nextCursor).toBeNull();
  });

  it("a folder id with = in it: the links Graph writes are followed", async () => {
    const id = "AAMkAGI2TG93AAA=";
    const raw = `https://graph.microsoft.com/v1.0/me/contactFolders/${id}/contacts/delta?$skiptoken=x`;
    const encoded = raw.replace("=/", "%3D/");
    expect(isAllowedDeltaLink(raw, id)).toBe(true);
    expect(isAllowedDeltaLink(encoded, id)).toBe(true);
    expect(isAllowedDeltaLink(raw, "AAMkAGI2TG93BBB=")).toBe(false);
  });

  it("a link that is not ours is a fault of the run, never a folder that is gone", async () => {
    const { client: c } = client({
      "/me/contactFolders/F1/contacts/delta": {
        value: [],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?x=1",
      },
    });
    const source = microsoftBookSource({
      client: c,
      emailAccountId: "e",
      grantedScope: "Contacts.Read",
    });
    await expect(
      source.readPage({
        book: { book: "folder:F1", kind: "saved" },
        mode: "full",
        syncToken: null,
        cursor: null,
      }),
    ).rejects.toThrow("Unexpected address book link");
  });

  it("a folder list that stops early is not complete", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `X${i}` }));
    const { client: c } = client({
      "/me/contacts": { value: [{ parentFolderId: "D" }] },
      "/me/contactFolders": {
        value: many,
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/me/contactFolders?$skip=150",
      },
    });
    const source = microsoftBookSource({
      client: c,
      emailAccountId: "e",
      grantedScope: "Contacts.Read",
    });
    const found = await source.discover([]);
    expect(found.complete).toBe(false);
    expect(found.books.length).toBeLessThanOrEqual(200);
  });

  it("refuses a next link that leaves the path", async () => {
    const { client: c } = client({
      "/me/contactFolders/F1/contacts/delta": {
        value: [],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?x=1",
      },
    });
    const source = microsoftBookSource({
      client: c,
      emailAccountId: "e",
      grantedScope: "Contacts.Read",
    });
    await expect(
      source.readPage({
        book: { book: "folder:F1", kind: "saved" },
        mode: "full",
        syncToken: null,
        cursor: null,
      }),
    ).rejects.toThrow("Unexpected address book link");
  });

  it("finds the default folder from a contact and each folder below it", async () => {
    const { client: c } = client({
      "/me/contacts": { value: [{ parentFolderId: "D" }] },
      "/me/contactFolders/D/childFolders": { value: [] },
      "/me/contactFolders/X/childFolders": { value: [{ id: "Y" }] },
      "/me/contactFolders/Y/childFolders": { value: [] },
      "/me/contactFolders": { value: [{ id: "X" }] },
    });
    const source = microsoftBookSource({
      client: c,
      emailAccountId: "e",
      grantedScope: "Contacts.Read",
    });
    const found = await source.discover([]);
    expect(found.books.map((b) => b.book).sort()).toEqual([
      "folder:D",
      "folder:X",
      "folder:Y",
    ]);
  });

  it("a known folder that no longer exists is not kept; one that does is", async () => {
    const notFound = () => {
      throw Object.assign(new Error("not found"), { statusCode: 404 });
    };
    const { client: c } = client({
      "/me/contacts": { value: [] },
      "/me/contactFolders/OLD": notFound,
      "/me/contactFolders/DEFAULT": { id: "DEFAULT" },
      "/me/contactFolders/DEFAULT/childFolders": { value: [] },
      "/me/contactFolders/OLD/childFolders": { value: [] },
      "/me/contactFolders": { value: [] },
    });
    const source = microsoftBookSource({
      client: c,
      emailAccountId: "e",
      grantedScope: "Contacts.Read",
    });
    const found = await source.discover([
      { book: "folder:OLD", kind: "saved" },
      { book: "folder:DEFAULT", kind: "saved" },
    ]);
    expect(found.books.map((b) => b.book)).toEqual(["folder:DEFAULT"]);
  });

  it("without Contacts.Read nothing is read", async () => {
    const { client: c, calls } = client({});
    const source = microsoftBookSource({
      client: c,
      emailAccountId: "e",
      grantedScope: "Mail.ReadWrite",
    });
    expect(await source.discover([])).toEqual({ books: [], denied: ["saved"] });
    expect(calls).toHaveLength(0);
  });

  it("only an access-denied 403 is a permission taken back", () => {
    expect(
      classifyGraphBookError({ statusCode: 403, code: "ErrorAccessDenied" }),
    ).toMatchObject({ failure: { kind: "denied" } });
    const mailbox = { statusCode: 403, code: "MailboxNotEnabledForRESTAPI" };
    expect(classifyGraphBookError(mailbox)).toBe(mailbox);
  });

  it("410 is an expired token, 404 a gone folder, 429 a limit", () => {
    for (const [status, kind] of [
      [410, "expired_token"],
      [404, "gone"],
      [429, "limit"],
    ] as const)
      expect(classifyGraphBookError({ statusCode: status })).toMatchObject({
        failure: { kind },
      });
  });
});
