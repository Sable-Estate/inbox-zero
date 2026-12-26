import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ keep: vi.fn() }));
vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: { findMany: async () => [] },
    chatReadConversation: { findMany: async () => [] },
  },
}));
vi.mock("@/utils/engine/search", () => ({
  keepLiveItems: (...args: unknown[]) => mocks.keep(...args),
}));
vi.mock("@/utils/search/search-everything", () => ({
  loadLedgerFiles: async () => new Map(),
}));

import { activityRows } from "@/utils/people/rows";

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

function ask(
  items: unknown[],
  places = new Map([["mine|m1", place]]),
  copyPlaces = async () => places,
) {
  return activityRows({
    userId: "u1",
    emailAccountId: "acc-1",
    personId: "person-1",
    items: items as never[],
    copyPlaces,
  });
}

beforeEach(() => {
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
