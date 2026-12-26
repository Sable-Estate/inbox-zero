import { beforeEach, describe, expect, it, vi } from "vitest";
import { EngineHttpError, findContacts } from "@/utils/engine/client";
import { searchEngine } from "@/utils/engine/search";
import {
  buildNewItemSearch,
  findNewItems,
  type ItemFilterContext,
  itemRunKey,
  keepsAsTrigger,
} from "@/utils/workflows/runner/new-item";

vi.mock("@/utils/engine/search", () => ({ searchEngine: vi.fn() }));
vi.mock("@/utils/engine/contacts", () => ({
  engineSubjectOfUser: vi.fn(async () => ({ personId: "p1", orgId: "o1" })),
}));
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  findContacts: vi.fn(),
}));

const now = new Date("2026-12-26T12:00:00Z");
const context: ItemFilterContext = {
  ownAddresses: new Set(["me@example.com"]),
  ownChatUserIds: new Set(["U-me"]),
};

type Item = Parameters<typeof keepsAsTrigger>[0]["item"];

function mail(extra: Record<string, unknown> = {}): Item {
  return {
    item_id: "m1",
    kind: "email",
    version: 1,
    op: "upsert",
    title: "Invoice",
    people: [
      { address: "anna@example.com", name: "Anna", role: "from" },
      { address: "me@example.com", role: "to" },
    ],
    dates: { sent_at: "2026-12-26T11:00:00Z" },
    container: { thread: "t1", folder: "inbox" },
    connection_id: "c1",
    source: "gmail",
    matched: [],
    ...extra,
  } as Item;
}

const keeps = (item: Item, match = {}) =>
  keepsAsTrigger({ item, match, context });

describe("buildNewItemSearch", () => {
  it("maps each match field to one filter", () => {
    const request = buildNewItemSearch({
      match: {
        sources: ["gmail", "slack"],
        people: ["anna@example.com", "bob@example.com"],
        words: ["invoice", "march"],
        tags: ["tag-1", "tag-2"],
        subject_id: "proj-1",
      },
      since: new Date("2026-12-26T10:00:00Z"),
      now,
    });
    expect(request).toEqual({
      query: "invoice march",
      filters: {
        dates: { from: "2026-12-26T10:00:00.000Z" },
        source: ["gmail", "slack"],
        people: [["anna@example.com", "bob@example.com"]],
        item_tags: ["tag-1", "tag-2"],
        project: "proj-1",
      },
      limit: 100,
    });
  });

  it("asks for nothing but the dates when match is empty", () => {
    const request = buildNewItemSearch({ match: {}, since: null, now });
    expect(request.query).toBeUndefined();
    expect(Object.keys(request.filters ?? {})).toEqual(["dates"]);
  });

  it("looks back at most 24 hours, even for an older since", () => {
    const request = buildNewItemSearch({
      match: {},
      since: new Date("2026-12-01T00:00:00Z"),
      now,
    });
    expect(request.filters?.dates?.from).toBe("2026-12-25T12:00:00.000Z");
  });

  it("starts at since when that is later than 24 hours ago", () => {
    const request = buildNewItemSearch({
      match: {},
      since: new Date("2026-12-26T10:00:00Z"),
      now,
    });
    expect(request.filters?.dates?.from).toBe("2026-12-26T10:00:00.000Z");
  });
});

describe("keepsAsTrigger", () => {
  it("keeps a mail from someone else", () => {
    expect(keeps(mail())).toBe(true);
  });

  it("leaves out my own mail", () => {
    expect(
      keeps(
        mail({
          people: [{ address: "ME@example.com", role: "from" }],
        }),
      ),
    ).toBe(false);
  });

  it("leaves out mail in the sent folder", () => {
    expect(keeps(mail({ container: { folder: "sent" } }))).toBe(false);
  });

  it("leaves out my own chat message and keeps another's", () => {
    const chat = (handle: string) =>
      ({
        item_id: "x",
        kind: "message",
        version: 1,
        op: "upsert",
        people: [{ handle, role: "from" }],
        dates: { created_at: "2026-12-26T11:00:00Z" },
        connection_id: "c2",
        source: "slack",
        matched: [],
      }) as Item;
    expect(keeps(chat("U-me"))).toBe(false);
    expect(keeps(chat("U-other"))).toBe(true);
  });

  it("leaves out attachment items of mail", () => {
    expect(keeps(mail({ kind: "file" }))).toBe(false);
    expect(keeps(mail({ kind: "file", source: "microsoft_mail" }))).toBe(false);
  });

  it("keeps a file from a drive", () => {
    expect(
      keeps(mail({ kind: "file", source: "google_drive", people: [] })),
    ).toBe(true);
  });

  it("leaves out a shared copy", () => {
    expect(keeps(mail({ shared: true }))).toBe(false);
  });

  it("leaves out an item without a date", () => {
    expect(keeps(mail({ dates: {} }))).toBe(false);
  });

  it("wants the named person as sender, not in copy", () => {
    const cc = mail({
      people: [
        { address: "bob@example.com", role: "from" },
        { address: "anna@example.com", role: "cc" },
      ],
    });
    const match = { people: ["anna@example.com"] };
    expect(keeps(cc, match)).toBe(false);
    expect(keeps(mail(), match)).toBe(true);
    expect(keeps(mail(), { people: ["ANNA@example.com"] })).toBe(true);
    expect(keeps(mail(), { people: ["carl@example.com"] })).toBe(false);
  });

  it("lets a shown name count for mail only when the address is known under that name", () => {
    const fake = mail({
      people: [
        { address: "somebody@else.example", name: "Anna", role: "from" },
      ],
    });
    const named = { people: ["Anna"] };
    expect(keeps(fake, named)).toBe(false);
    const known = new Map([["anna", new Set(["anna@example.com"])]]);
    const keepsKnown = (item: Item) =>
      keepsAsTrigger({ item, match: named, context, namedAddresses: known });
    expect(keepsKnown(fake)).toBe(false);
    expect(keepsKnown(mail())).toBe(true);
  });

  it("lets an address match always, and a name match a chat as before", () => {
    const fake = mail({
      people: [{ address: "anna@example.com", name: "Someone", role: "from" }],
    });
    expect(keeps(fake, { people: ["anna@example.com"] })).toBe(true);
  });

  it("matches the sender of a chat by handle", () => {
    const item = {
      item_id: "x",
      kind: "message",
      version: 1,
      op: "upsert",
      people: [
        { handle: "U-anna", name: "Anna", role: "from" },
        { handle: "U-bob", role: "to" },
      ],
      dates: { created_at: "2026-12-26T11:00:00Z" },
      connection_id: "c2",
      source: "slack",
      matched: [],
    } as Item;
    expect(keeps(item, { people: ["U-anna"] })).toBe(true);
    expect(keeps(item, { people: ["U-bob"] })).toBe(false);
  });
});

describe("itemRunKey", () => {
  it("is made of the connection and the item", () => {
    expect(itemRunKey({ connection_id: "c1", item_id: "m1" })).toBe(
      "item:c1:m1",
    );
  });
});

describe("findNewItems", () => {
  beforeEach(() => vi.mocked(searchEngine).mockReset());

  const look = () =>
    findNewItems({
      userId: "u1",
      match: {},
      since: new Date("2026-12-26T00:00:00Z"),
      now,
      context,
    });

  it("returns the kept items oldest first with their run keys", async () => {
    vi.mocked(searchEngine).mockResolvedValueOnce({
      items: [
        mail({ item_id: "new", dates: { sent_at: "2026-12-26T11:30:00Z" } }),
        mail({
          item_id: "own",
          people: [{ address: "me@example.com", role: "from" }],
        }),
        mail({ item_id: "old", dates: { sent_at: "2026-12-26T09:00:00Z" } }),
      ],
      next_cursor: null,
    } as never);
    const hits = await look();
    expect(hits.map((h) => h.runKey)).toEqual(["item:c1:old", "item:c1:new"]);
    expect(hits[0].item).toMatchObject({
      connectionId: "c1",
      itemId: "old",
      kind: "email",
      source: "gmail",
      threadId: "t1",
      people: ["anna@example.com", "me@example.com"],
    });
  });

  it("leaves out mail from before the start even when the engine gives it", async () => {
    vi.mocked(searchEngine).mockResolvedValueOnce({
      items: [mail({ dates: { sent_at: "2026-12-25T11:00:00Z" } })],
      next_cursor: null,
    } as never);
    expect(await look()).toEqual([]);
  });

  it("follows the cursor and stops after a fixed number of pages", async () => {
    vi.mocked(searchEngine).mockImplementation(
      async () => ({ items: [], next_cursor: "more" }) as never,
    );
    await look();
    expect(searchEngine).toHaveBeenCalledTimes(5);
    expect(vi.mocked(searchEngine).mock.calls[1][1].cursor).toBe("more");
  });

  it("stops when there is no next cursor", async () => {
    vi.mocked(searchEngine)
      .mockResolvedValueOnce({ items: [], next_cursor: "p2" } as never)
      .mockResolvedValueOnce({ items: [], next_cursor: null } as never);
    await look();
    expect(searchEngine).toHaveBeenCalledTimes(2);
  });

  it("finds nothing, without an error, for a tag or project that is gone", async () => {
    vi.mocked(searchEngine).mockRejectedValueOnce(
      new EngineHttpError(404, "not_found"),
    );
    expect(await look()).toEqual([]);
  });

  it("keeps what earlier pages gave when a later page answers 404", async () => {
    vi.mocked(searchEngine)
      .mockResolvedValueOnce({
        items: [mail({ item_id: "first" })],
        next_cursor: "p2",
      } as never)
      .mockRejectedValueOnce(new EngineHttpError(404, "not_found"));
    expect((await look()).map((hit) => hit.runKey)).toEqual(["item:c1:first"]);
  });

  it("passes on any other error", async () => {
    vi.mocked(searchEngine).mockRejectedValueOnce(
      new EngineHttpError(0, "no_answer"),
    );
    await expect(look()).rejects.toBeInstanceOf(EngineHttpError);
  });

  it("gives the same run key for the same item however often it is found or changed", async () => {
    const keys = new Set<string>();
    for (let pass = 0; pass < 10; pass++) {
      vi.mocked(searchEngine).mockResolvedValueOnce({
        items: [mail({ version: pass, title: `changed ${pass}` })],
        next_cursor: null,
      } as never);
      for (const hit of await look()) keys.add(hit.runKey);
    }
    expect([...keys]).toEqual(["item:c1:m1"]);
  });
});

describe("findNewItems with a named person", () => {
  beforeEach(() => {
    vi.mocked(searchEngine).mockReset();
    vi.mocked(findContacts).mockReset();
  });

  const lookNamed = () =>
    findNewItems({
      userId: "u1",
      match: { people: ["Anna"] },
      since: new Date("2026-12-26T00:00:00Z"),
      now,
      context,
    });
  const annaContact = (extra: Record<string, unknown> = {}) => ({
    contacts: [
      {
        id: "k1",
        name: "Anna",
        names: ["Anna"],
        addresses: ["anna@example.com"],
        handles: [],
        automatic: false,
        me: false,
        saved: true,
        written_to: true,
        ...extra,
      },
    ],
    next_cursor: null,
  });

  it("starts nothing for a wrong address with the right name", async () => {
    vi.mocked(findContacts).mockResolvedValue(annaContact() as never);
    vi.mocked(searchEngine).mockResolvedValue({
      items: [
        mail({
          people: [
            { address: "somebody@else.example", name: "Anna", role: "from" },
          ],
        }),
      ],
      next_cursor: null,
    } as never);
    expect(await lookNamed()).toEqual([]);
  });

  it("starts once for the known address of that name", async () => {
    vi.mocked(findContacts).mockResolvedValue(annaContact() as never);
    vi.mocked(searchEngine).mockResolvedValue({
      items: [mail()],
      next_cursor: null,
    } as never);
    expect((await lookNamed()).map((h) => h.runKey)).toEqual(["item:c1:m1"]);
    expect(vi.mocked(findContacts).mock.calls[0][1]).toMatchObject({
      written_to: true,
    });
  });

  it("passes on an error of the contacts, so a look that could not tell finds nothing and is made again", async () => {
    vi.mocked(findContacts).mockRejectedValue(
      new EngineHttpError(0, "no_answer"),
    );
    vi.mocked(searchEngine).mockResolvedValue({
      items: [mail()],
      next_cursor: null,
    } as never);
    await expect(lookNamed()).rejects.toBeInstanceOf(EngineHttpError);
  });
});
