import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  subject: vi.fn(),
  findContacts: vi.fn(),
  getContact: vi.fn(),
}));
vi.mock("@/utils/engine/contacts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/contacts")>()),
  engineSubjectOfUser: (...args: unknown[]) => mocks.subject(...args),
  ownAddressesOf: async () => new Set<string>(),
}));
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  findContacts: (...args: unknown[]) => mocks.findContacts(...args),
  getContact: (...args: unknown[]) => mocks.getContact(...args),
}));
vi.mock("@/utils/projects/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/projects/access")>()),
  getProjectPerson: async () => null,
}));

import { EngineHttpError } from "@/utils/engine/client";
import { peopleOutcome } from "@/utils/people/access";
import { listPeople } from "@/utils/people/list";
import { readPerson } from "@/utils/people/person";

const subject = { personId: "p1", orgId: "o1" };

function contact(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name: `Person ${id}`,
    names: [],
    addresses: [`${id}@example.test`],
    handles: [],
    item_count: 1,
    newest_date: "2026-12-01T10:00:00Z",
    automatic: false,
    me: false,
    saved: false,
    written_to: false,
    linkedin: null,
    suggestions: [],
    ...over,
  };
}

const automatic = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    contact(`auto-${from + i}`, { automatic: true }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.subject.mockResolvedValue(subject);
});

describe("the list of people", () => {
  it("makes no engine call when the engine is off or the person is not known to it", async () => {
    mocks.subject.mockResolvedValue(null);
    expect(
      await peopleOutcome(() => listPeople("u1", { automatic: false })),
    ).toEqual({ status: "unavailable" });
    expect(await peopleOutcome(() => readPerson("u1", "c1"))).toEqual({
      status: "unavailable",
    });
    expect(mocks.findContacts).not.toHaveBeenCalled();
    expect(mocks.getContact).not.toHaveBeenCalled();
  });

  it("reads on past 120 automatic senders until it has the first people, and hands on the engine's cursor", async () => {
    mocks.findContacts
      .mockResolvedValueOnce({ contacts: automatic(0, 50), next_cursor: "c1" })
      .mockResolvedValueOnce({ contacts: automatic(50, 50), next_cursor: "c2" })
      .mockResolvedValueOnce({
        contacts: [
          ...automatic(100, 20),
          contact("ann"),
          contact("me", { me: true }),
          contact("bob"),
        ],
        next_cursor: null,
      });
    const { rows, nextCursor } = await listPeople("u1", { automatic: false });
    expect(rows.map((r) => r.id)).toEqual(["ann", "bob"]);
    // Fewer than 50 people: it read on, always with the same page size.
    expect(mocks.findContacts).toHaveBeenCalledTimes(3);
    expect(
      mocks.findContacts.mock.calls.map(([, request]) => request.limit),
    ).toEqual([50, 50, 50]);
    expect(mocks.findContacts.mock.calls[1][1].cursor).toBe("c1");
    expect(nextCursor).toBeNull();
  });

  it("reads at most five pages and gives the cursor on when there are still no people", async () => {
    mocks.findContacts.mockImplementation(async (_s, request) => ({
      contacts: automatic(0, 50),
      next_cursor: `after-${request.cursor ?? "start"}`,
    }));
    const { rows, nextCursor } = await listPeople("u1", { automatic: false });
    expect(rows).toEqual([]);
    expect(mocks.findContacts).toHaveBeenCalledTimes(5);
    expect(nextCursor).toMatch(/^after-/);
  });

  it("stops at 50 people and shows only automatic senders when asked", async () => {
    mocks.findContacts.mockResolvedValue({
      contacts: Array.from({ length: 50 }, (_, i) => contact(`p${i}`)),
      next_cursor: "more",
    });
    const people = await listPeople("u1", { automatic: false });
    expect(people.rows).toHaveLength(50);
    expect(people.nextCursor).toBe("more");
    expect(mocks.findContacts).toHaveBeenCalledTimes(1);

    mocks.findContacts.mockResolvedValue({
      contacts: [contact("ann"), ...automatic(0, 2)],
      next_cursor: null,
    });
    const quiet = await listPeople("u1", { automatic: true });
    expect(quiet.rows.map((r) => r.id)).toEqual(["auto-0", "auto-1"]);
  });

  it("sends a whole address as the address and other text as words", async () => {
    mocks.findContacts.mockResolvedValue({ contacts: [], next_cursor: null });
    await listPeople("u1", { text: "Ann@One.example", automatic: false });
    await listPeople("u1", { text: "ann q", automatic: false });
    expect(mocks.findContacts.mock.calls[0][1]).toMatchObject({
      address: "Ann@One.example",
    });
    expect(mocks.findContacts.mock.calls[1][1]).toMatchObject({
      words: "ann q",
    });
  });

  it("marks an address book entry that has no item yet", async () => {
    mocks.findContacts.mockResolvedValue({
      contacts: [contact("ann", { item_count: 0, newest_date: null })],
      next_cursor: null,
    });
    const { rows } = await listPeople("u1", { automatic: false });
    expect(rows[0].lastDate).toBeNull();
  });
});

describe("a person's page", () => {
  it("is not available for yourself, and never gives out chat ids", async () => {
    mocks.getContact.mockResolvedValue(contact("me", { me: true }));
    expect(await peopleOutcome(() => readPerson("u1", "me"))).toEqual({
      status: "unavailable",
    });
    mocks.getContact.mockResolvedValue(
      contact("ann", { handles: ["U12345"], names: ["Person ann", "A."] }),
    );
    const result = await peopleOutcome(() => readPerson("u1", "ann"));
    expect(result).toMatchObject({
      status: "ok",
      data: { id: "ann", names: ["A."], projectsTab: false },
    });
    expect(JSON.stringify(result)).not.toContain("U12345");
  });

  it("answers the same for a contact that is not found and another person's", async () => {
    mocks.getContact.mockRejectedValue(new EngineHttpError(404, "not_found"));
    expect(await peopleOutcome(() => readPerson("u1", "x"))).toEqual({
      status: "unavailable",
    });
    mocks.getContact.mockRejectedValue(new EngineHttpError(0, "unreachable"));
    expect(await peopleOutcome(() => readPerson("u1", "x"))).toEqual({
      status: "unreachable",
    });
  });

  it("starts again from the top when the cursor is no longer known, and logs no name or address", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation((...args) => {
        lines.push(args.map(String).join(" "));
      });
    mocks.findContacts.mockRejectedValue(
      new EngineHttpError(400, "invalid_cursor"),
    );
    expect(
      await peopleOutcome(() =>
        listPeople("u1", {
          text: "ann@one.example Ann Quill",
          cursor: "old",
          automatic: false,
        }),
      ),
    ).toEqual({ status: "restart" });
    expect(lines.join("\n")).not.toMatch(/ann@one|Quill/i);
  });
});

describe("the same-person question on a person's page", () => {
  const pair = (other: string) => ({
    kind: "same_person",
    contacts: ["ann", other],
    name: other,
    // Not in the order of `contacts`, and one is a chat id.
    addresses: ["U12345", `${other}@example.test`],
  });
  const read = () => peopleOutcome(() => readPerson("u1", "ann"));

  function answers(
    others: Record<string, Record<string, unknown>>,
    ann: unknown,
  ) {
    mocks.getContact.mockImplementation(async (_s, id: string) =>
      id === "ann"
        ? ann
        : id in others
          ? contact(id, others[id])
          : Promise.reject(new EngineHttpError(404, "not_found")),
    );
  }

  it("names the first other person that has an address, read as itself", async () => {
    answers(
      { bare: { addresses: [] }, bob: { name: "Bob Reed" } },
      contact("ann", { suggestions: [pair("bare"), pair("bob")] }),
    );
    const result = await read();
    expect(result).toMatchObject({
      status: "ok",
      data: {
        samePerson: {
          contactId: "bob",
          name: "Bob Reed",
          address: "bob@example.test",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("U12345");
  });

  it("asks nothing when this person has no email address", async () => {
    answers(
      { bob: {} },
      contact("ann", { addresses: [], suggestions: [pair("bob")] }),
    );
    expect(await read()).toMatchObject({ data: { samePerson: null } });
    expect(mocks.getContact).toHaveBeenCalledTimes(1);
  });

  it("reads at most five others, all with the one limit of their own", async () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    answers(
      Object.fromEntries(ids.map((id) => [id, { addresses: [] }])),
      contact("ann", { suggestions: ids.map(pair) }),
    );
    expect(await read()).toMatchObject({ data: { samePerson: null } });
    expect(mocks.getContact).toHaveBeenCalledTimes(1 + 5);
    const signals = mocks.getContact.mock.calls
      .slice(1)
      .map(([, , o]) => o?.signal);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
    expect(new Set(signals).size).toBe(1);
  });

  it("reads the others side by side and the first in the order of the suggestions wins", async () => {
    const started: string[] = [];
    mocks.getContact.mockImplementation(async (_s, id: string) => {
      if (id === "ann")
        return contact("ann", { suggestions: [pair("slow"), pair("fast")] });
      started.push(id);
      if (id === "slow") await new Promise((r) => setTimeout(r, 200));
      return contact(id);
    });
    const began = Date.now();
    const result = await read();
    expect(started).toEqual(["slow", "fast"]);
    expect(result).toMatchObject({
      data: { samePerson: { contactId: "slow" } },
    });
    expect(Date.now() - began).toBeLessThan(1000);
  });

  it("names the first match at once, without waiting for later ones that hang", async () => {
    let hanging: AbortSignal | undefined;
    mocks.getContact.mockImplementation(
      (_s, id: string, options?: { signal?: AbortSignal }) => {
        if (id === "ann")
          return Promise.resolve(
            contact("ann", { suggestions: [pair("fast"), pair("hangs")] }),
          );
        if (id === "fast") return Promise.resolve(contact("fast"));
        hanging = options?.signal;
        return new Promise((_resolve, reject) =>
          options?.signal?.addEventListener("abort", () =>
            reject(new EngineHttpError(0, "timeout")),
          ),
        );
      },
    );
    expect(await read()).toMatchObject({
      data: { samePerson: { contactId: "fast" } },
    });
    // Waiting for the one that hangs would end only when its limit runs out.
    expect(hanging).toBeInstanceOf(AbortSignal);
    expect(hanging?.aborted).toBe(false);
  });

  it("asks no question, and opens the page, when the others come too late", async () => {
    mocks.getContact.mockImplementation(
      (_s, id: string, options?: { signal?: AbortSignal }) =>
        id === "ann"
          ? Promise.resolve(contact("ann", { suggestions: [pair("late")] }))
          : new Promise((_resolve, reject) =>
              options?.signal?.addEventListener("abort", () =>
                reject(new EngineHttpError(0, "timeout")),
              ),
            ),
    );
    const began = Date.now();
    expect(await read()).toMatchObject({
      status: "ok",
      data: { id: "ann", samePerson: null },
    });
    expect(Date.now() - began).toBeLessThan(2500);
  }, 5000);

  it("still opens the page when the other person can't be read", async () => {
    answers({}, contact("ann", { suggestions: [pair("gone")] }));
    expect(await read()).toMatchObject({
      status: "ok",
      data: { id: "ann", samePerson: null },
    });
  });
});
