import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ keep: vi.fn(), own: vi.fn() }));
vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: { findMany: async () => [] },
    chatReadConversation: { findMany: async () => [] },
    $queryRaw: (...args: unknown[]) => mocks.own(...args),
  },
}));
vi.mock("@/utils/engine/search", () => ({
  keepLiveItems: (...args: unknown[]) => mocks.keep(...args),
}));
vi.mock("@/utils/search/search-everything", () => ({
  loadLedgerFiles: async () => new Map(),
}));

import { activityRows, type PlaceKeys } from "@/utils/people/rows";

const place = {
  projectId: "p1",
  projectName: "Harbor",
  shareId: "share-1",
};

function mail(id: string, connection: string, over = {}) {
  return {
    connection_id: connection,
    item_id: id,
    kind: "email",
    source: "gmail",
    title: `Mail ${id}`,
    dates: { sent_at: "2026-12-01T10:00:00Z" },
    direction: "with",
    ...over,
  } as never;
}

async function ask(
  items: unknown[],
  places = new Map([["mine|m1", place]]),
  copyPlaces: (keys: PlaceKeys) => Promise<{
    places: typeof places;
    complete: boolean;
  }> = async () => ({ places, complete: true }),
  originalsOf: (copies: unknown[]) => Promise<Set<string>> = async () =>
    new Set(["mine|m1"]),
) {
  const { rows } = await askFull(items, copyPlaces, originalsOf);
  return rows;
}

function askFull(
  items: unknown[],
  copyPlaces: (keys: PlaceKeys) => Promise<{
    places: Map<string, typeof place>;
    complete: boolean;
  }>,
  originalsOf: (copies: unknown[]) => Promise<Set<string>> = async () =>
    new Set(["mine|m1"]),
) {
  return activityRows({
    userId: "u1",
    emailAccountId: "acc-1",
    personId: "person-1",
    items: items as never[],
    copyPlaces,
    originalsOf: originalsOf as never,
  });
}

beforeEach(() => {
  mocks.own.mockResolvedValue([]);
  mocks.keep.mockImplementation(
    async (_u: string, _p: string, items: { connection_id: string }[]) => ({
      existing: [{ id: "mine", sourceRowId: "acc-1", source: "gmail" }],
      keptItems: items.filter((i) => i.connection_id === "mine"),
    }),
  );
});

describe("Everything on a person's page", () => {
  it("shows a mail that was added to a project once, as itself, with the project's name", async () => {
    const rows = await ask([
      mail("m1", "mine"),
      mail("m1", "mine", { shared: true }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("Mail m1");
    expect(rows[0].inProject).toEqual({ id: "p1", name: "Harbor" });
    expect(rows[0].open).not.toMatchObject({
      href: expect.stringContaining("/projects/"),
    });
  });

  it("drops the copy when its original is on another page of the list", async () => {
    const rows = await ask([mail("m1", "mine", { shared: true })]);
    expect(rows).toEqual([]);
  });

  it("annotates an original whose copy is on another page", async () => {
    const rows = await ask([mail("m1", "mine")]);
    expect(rows).toHaveLength(1);
    expect(rows[0].inProject?.name).toBe("Harbor");
  });

  it("keeps a colleague's copy, which has no original of this person's, as its own row", async () => {
    const rows = await ask(
      [mail("c1", "colleague", { shared: true })],
      new Map([["colleague|c1", place]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].open).toMatchObject({ type: "internal" });
    expect(rows[0].inProject?.name).toBe("Harbor");
  });

  it("still lists rows, without a project name, when the project lookup fails and no copy is on the page", async () => {
    const rows = await ask([mail("m1", "mine")], undefined, async () => {
      throw new Error("engine down");
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].inProject).toBeNull();
  });
});

describe("Everything on a person's page: files", () => {
  const filePlace = { ...place, shareId: "share-file" };
  const file = (over = {}) =>
    mail("f1", "mine", { kind: "file", source: "drive", ...over });

  it("shows a file that was added to a project once, with the project's name", async () => {
    const rows = await ask(
      [file(), file({ shared: true })],
      new Map([["mine|f1", filePlace]]),
      undefined,
      async () => new Set(["mine|f1"]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("file");
    expect(rows[0].inProject).toEqual({ id: "p1", name: "Harbor" });
  });

  it("drops the file's copy when its original is on another page of the list", async () => {
    const rows = await ask(
      [file({ shared: true })],
      new Map([["mine|f1", filePlace]]),
      undefined,
      async () => new Set(["mine|f1"]),
    );
    expect(rows).toEqual([]);
  });
});

describe("a copy whose original is gone", () => {
  it("stands alone, in its project, when the original is not in the index", async () => {
    const rows = await ask(
      [mail("m1", "mine", { shared: true })],
      undefined,
      undefined,
      async () => new Set(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].inProject).toEqual({ id: "p1", name: "Harbor" });
    expect(rows[0].open).toMatchObject({ type: "internal" });
  });

  it("asks for the originals of all copies of the page in one look-up", async () => {
    const originalsOf = vi.fn(
      async (_copies: unknown[]) => new Set(["mine|m1"]),
    );
    const places = new Map([
      ["mine|m1", place],
      ["mine|m2", { ...place, shareId: "share-2" }],
    ]);
    const rows = await ask(
      [
        mail("m1", "mine", { shared: true }),
        mail("m2", "mine", { shared: true }),
      ],
      places,
      undefined,
      originalsOf,
    );
    expect(originalsOf).toHaveBeenCalledTimes(1);
    expect(originalsOf.mock.calls[0][0]).toHaveLength(2);
    expect(rows.map((r) => r.title)).toEqual(["Mail m2"]);
  });

  it("does not look up an original that is on the page", async () => {
    const originalsOf = vi.fn(async () => new Set<string>());
    const rows = await ask(
      [mail("m1", "mine"), mail("m1", "mine", { shared: true })],
      undefined,
      undefined,
      originalsOf,
    );
    expect(originalsOf).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it("keeps the copy alone when the look-up fails", async () => {
    const rows = await ask(
      [mail("m1", "mine", { shared: true })],
      undefined,
      undefined,
      async () => {
        throw new Error("engine down");
      },
    );
    expect(rows).toHaveLength(1);
  });
});

describe("places for copies that stand alone", () => {
  const unfinished = async (_keys: PlaceKeys) => ({
    places: new Map<string, typeof place>(),
    complete: false,
  });

  it("asks only for the keys of copies without an original", async () => {
    const copyPlaces = vi.fn(unfinished);
    await askFull(
      [
        mail("c1", "mine", { shared: true }),
        mail("c2", "mine", { shared: true }),
      ],
      copyPlaces,
      async () => new Set(["mine|c1"]),
    );
    expect(copyPlaces).toHaveBeenCalledWith({
      standing: ["mine|c2"],
      originals: [],
    });
  });

  it("needs no place when every copy has its original, and the page opens", async () => {
    const copyPlaces = vi.fn(unfinished);
    const { rows } = await askFull(
      [mail("c1", "mine", { shared: true }), mail("m1", "mine")],
      copyPlaces,
      async () => new Set(["mine|c1"]),
    );
    expect(copyPlaces.mock.calls[0][0].standing).toEqual([]);
    expect(rows).toHaveLength(1);
  });

  it("never shows the title of a copy without a place after an incomplete scan; it counts in the note", async () => {
    const { rows, omitted } = await askFull(
      [mail("c1", "mine", { shared: true })],
      unfinished,
      async () => new Set(),
    );
    expect(JSON.stringify(rows)).not.toContain("Mail c1");
    expect(rows).toEqual([]);
    expect(omitted).toBe(1);
  });

  it("a deleted copy is gone, whatever the scan, and does not count", async () => {
    for (const copyPlaces of [
      unfinished,
      async () => ({ places: new Map(), complete: true }),
    ]) {
      const { rows, omitted } = await askFull(
        [mail("c1", "mine", { shared: true, op: "delete" })],
        copyPlaces,
        async () => new Set(),
      );
      expect(rows).toEqual([]);
      expect(omitted).toBe(0);
    }
  });

  it("does not look for the place of a deleted copy, and leaves it out even when a place is known", async () => {
    const copyPlaces = vi.fn(async () => ({
      places: new Map([["mine|c1", place]]),
      complete: true,
    }));
    const { rows, omitted } = await askFull(
      [mail("c1", "mine", { shared: true, op: "delete" })],
      copyPlaces,
      async () => new Set(),
    );
    for (const [keys] of copyPlaces.mock.calls as unknown as [PlaceKeys][])
      expect(keys.standing).toEqual([]);
    expect(rows).toEqual([]);
    expect(omitted).toBe(0);
  });

  it("treats a failed place look-up like an incomplete one: the page opens, the copy counts, no title", async () => {
    const { rows, omitted } = await askFull(
      [mail("c1", "mine", { shared: true })],
      async () => {
        throw new Error("down");
      },
      async () => new Set(),
    );
    expect(rows).toEqual([]);
    expect(omitted).toBe(1);
  });

  it("leaves a copy out silently when the scan was complete and it has no place", async () => {
    const { rows, omitted } = await askFull(
      [mail("c1", "mine", { shared: true })],
      async () => ({ places: new Map(), complete: true }),
      async () => new Set(),
    );
    expect(rows).toEqual([]);
    expect(omitted).toBe(0);
  });
});

describe("places that are incomplete", () => {
  const incomplete = async () => ({
    places: new Map([["mine|m1", place]]),
    complete: false,
  });

  it("never answers 'try again' for a copy that has no place", async () => {
    const { rows, omitted } = await askFull(
      [mail("c1", "colleague", { shared: true })],
      incomplete,
      async () => new Set(),
    );
    expect(rows).toEqual([]);
    expect(omitted).toBe(1);
  });

  it("still lists a page without a copy, without the project's name", async () => {
    const rows = await ask([mail("m2", "mine")], undefined, async () => ({
      places: new Map(),
      complete: false,
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0].inProject).toBeNull();
  });
});

describe("a mail whose mailbox was linked anew", () => {
  const own = [{ connectionId: "old", itemId: "m1", source: "gmail" }];

  it("shows once, as the original, with the project's name, when its own copy has an old connection id", async () => {
    mocks.own.mockResolvedValue(own);
    const rows = await ask(
      [mail("m1", "mine"), mail("m1", "old", { shared: true })],
      new Map([["old|m1", place]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("Mail m1");
    expect(rows[0].inProject).toEqual({ id: "p1", name: "Harbor" });
  });

  it("names the project on the original when the copy is on another page", async () => {
    mocks.own.mockResolvedValue(own);
    const rows = await ask([mail("m1", "mine")], new Map([["old|m1", place]]));
    expect(rows).toHaveLength(1);
    expect(rows[0].inProject?.name).toBe("Harbor");
  });

  it("keeps a colleague's copy of the same mail as a row of its own, and looks for no original of it", async () => {
    const originalsOf = vi.fn(async (_copies: unknown[]) => new Set<string>());
    const rows = await ask(
      [mail("m1", "mine"), mail("m1", "colleague", { shared: true })],
      new Map([["colleague|m1", place]]),
      undefined,
      originalsOf,
    );
    expect(originalsOf).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(rows[1].open).toMatchObject({
      type: "internal",
      href: expect.stringContaining("/projects/"),
    });
  });
});
