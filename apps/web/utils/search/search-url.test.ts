import { describe, expect, it } from "vitest";
import { parseSearchQuery } from "./search-words";
import {
  buildSearchApiQuery,
  buildSearchApiUrl,
  readSearchPageState,
  resolveInWordAccountIds,
  writeSearchPageState,
} from "./search-url";

describe("search page address", () => {
  it("the address brings back the same search", () => {
    const state = {
      q: "lease from:dana has:file",
      kind: "email" as const,
      accountIds: ["account-work", "account-home"],
    };
    const params = writeSearchPageState(state);
    expect(params.toString()).toBe(
      "q=lease+from%3Adana+has%3Afile&kind=email&accounts=account-work%2Caccount-home",
    );
    expect(readSearchPageState(params)).toEqual(state);
  });

  it("defaults are omitted and an unknown kind falls back to all", () => {
    expect(
      writeSearchPageState({ q: "", kind: "all", accountIds: [] }).toString(),
    ).toBe("");
    expect(
      readSearchPageState(new URLSearchParams("q=lease&kind=bogus")),
    ).toEqual({ q: "lease", kind: "all", accountIds: [] });
  });
});

describe("buildSearchApiQuery and buildSearchApiUrl", () => {
  it("maps words to the server fields", () => {
    const parsed = parseSearchQuery(
      "lease from:dana before:2026-12-01 after:2026-11-01 in:work",
    );
    const query = buildSearchApiQuery(parsed, "all", ["account-work"]);
    expect(query).toEqual({
      text: "lease",
      person: "dana",
      from: "2026-11-01",
      to: "2026-12-01",
      emailAccountIds: ["account-work"],
    });
    const url = buildSearchApiUrl(query);
    expect(url).toContain("text=lease");
    expect(url).toContain("person=dana");
    expect(url).toContain("from=2026-11-01");
    expect(url).toContain("to=2026-12-01");
    expect(url).toContain("emailAccountId=account-work");
  });

  it("maps the kind chips to sources", () => {
    const parsed = parseSearchQuery("lease");
    expect(buildSearchApiQuery(parsed, "all").sources).toBeUndefined();
    expect(buildSearchApiQuery(parsed, "email").sources).toEqual(["mail"]);
    expect(buildSearchApiQuery(parsed, "chat").sources).toEqual(["chats"]);
    expect(buildSearchApiQuery(parsed, "file").sources).toEqual(["files"]);
  });

  it("has:file is not sent to the server", () => {
    const parsed = parseSearchQuery("lease has:file");
    expect(buildSearchApiQuery(parsed, "all")).toEqual({ text: "lease" });
  });
});

describe("resolveInWordAccountIds", () => {
  const mailboxes = [
    { id: "account-work", email: "alex@northfield.example", name: "Work" },
    {
      id: "account-home",
      email: "alex.morgan@mailbox.example",
      name: "Personal",
    },
  ];

  it("matches a mailbox by name or address", () => {
    expect(
      resolveInWordAccountIds(parseSearchQuery("in:work"), mailboxes),
    ).toEqual({ ids: ["account-work"], unmatched: [] });
    expect(
      resolveInWordAccountIds(
        parseSearchQuery("in:mailbox.example"),
        mailboxes,
      ),
    ).toEqual({ ids: ["account-home"], unmatched: [] });
  });

  it("reports an in: word that matches no mailbox", () => {
    expect(
      resolveInWordAccountIds(parseSearchQuery("in:nowhere"), mailboxes),
    ).toEqual({ ids: [], unmatched: ["nowhere"] });
  });

  it("no in: word means no restriction", () => {
    expect(
      resolveInWordAccountIds(parseSearchQuery("lease"), mailboxes),
    ).toEqual({ ids: [], unmatched: [] });
  });
});
