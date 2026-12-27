import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { encryptToken } from "@/utils/encryption";
import { clearCrmCache } from "@/utils/crm/cache";
import { resetSalesforceSessions } from "@/utils/crm/salesforce/api";
import {
  FAKE_INSTANCE,
  type FakePerson,
  createFakeSalesforce,
} from "@/__tests__/helpers/fake-salesforce";
import { readContactPart, readProjectPart } from "@/utils/crm/part";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    ...original,
    env: {
      ...original.env,
      SALESFORCE_CLIENT_ID: "made-up-app-id",
      SALESFORCE_CLIENT_SECRET: "made-up-app-secret",
      EMAIL_ENCRYPT_SECRET: "made-up-secret-for-tests-0123456789",
      EMAIL_ENCRYPT_SALT: "made-up-salt",
    },
  };
});

const ada: FakePerson = {
  accessToken: "tok-a",
  refreshToken: "ref-a",
  hiddenFields: [],
  refusedObjects: [],
};
const bob: FakePerson = {
  accessToken: "tok-b",
  refreshToken: "ref-b",
  hiddenFields: ["Opportunity.Amount"],
  refusedObjects: ["Case"],
};

let fake: ReturnType<typeof createFakeSalesforce>;
const rows = new Map<string, Record<string, unknown>>();

function link(userId: string, person: FakePerson, needsReconnect = false) {
  rows.set(userId, {
    id: `link-${userId}`,
    updatedAt: new Date("2026-12-27T10:00:00Z"),
    userId,
    isSandbox: false,
    instanceUrl: FAKE_INSTANCE,
    accessToken: encryptToken(person.accessToken),
    refreshToken: encryptToken(person.refreshToken),
    expiresAt: new Date(Date.now() + 3_600_000),
    needsReconnect,
  });
}

beforeEach(() => {
  rows.clear();
  fake = createFakeSalesforce({ ada, bob });
  vi.stubGlobal("fetch", fake.fetch);
  prisma.salesforceConnection.findUnique.mockImplementation(
    (async ({ where }: { where: { userId: string } }) =>
      rows.get(where.userId) ?? null) as never,
  );
  link("ada", ada);
  link("bob", bob);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearCrmCache();
  resetSalesforceSessions();
});

describe("the Salesforce part of a contact page", () => {
  it("shows contact, account, open deals, open cases and the owner", async () => {
    const part = await readContactPart("ada", ["ada@northwind.example"]);
    if (part.status !== "ok") throw new Error(part.status);
    const [view] = part.views;
    expect(view.match).toBe("email");
    expect(view.person?.name).toBe("Ada O'Neil");
    expect(view.account?.name).toBe("Northwind Made-Up");
    expect(view.deals.map((d) => d.name)).toEqual(["Spring renewal"]);
    expect(view.cases).toHaveLength(1);
    expect(view.ownerName).toBe("Olive Owner");
    expect(view.person?.url).toContain("Contact/003A");
  });

  it("matches a lead by its address", async () => {
    const part = await readContactPart("ada", ["lee@leads.example"]);
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views[0].person?.kind).toBe("lead");
    expect(part.views[0].account).toBeNull();
  });

  it("matches by domain only the account, marked as the same company", async () => {
    const part = await readContactPart("ada", ["new.person@northwind.example"]);
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views[0].match).toBe("domain");
    expect(part.views[0].person).toBeNull();
    expect(part.views[0].account?.id).toBe("001A");
  });

  it("prefers an exact address match over a same-company match", async () => {
    const part = await readContactPart("ada", [
      "new.person@northwind.example",
      "ada@northwind.example",
    ]);
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views[0].match).toBe("email");
    expect(part.views[0].person?.name).toBe("Ada O'Neil");
  });

  it("does not match a public mail domain", async () => {
    expect(await readContactPart("ada", ["someone@gmail.com"])).toEqual({
      status: "none",
    });
  });

  it("says nothing was found", async () => {
    expect(await readContactPart("ada", ["x@unknown.example"])).toEqual({
      status: "none",
    });
  });

  it("answers for a person who is not linked, a lost link, a pause and a hang", async () => {
    expect(
      (await readContactPart("nobody", ["ada@northwind.example"])).status,
    ).toBe("not_linked");
    link("bob", bob, true);
    expect(
      (await readContactPart("bob", ["ada@northwind.example"])).status,
    ).toBe("reconnect");
    fake.state.limit = 403;
    expect((await readContactPart("ada", ["a@northwind.example"])).status).toBe(
      "busy",
    );
    fake.state.limit = null;
    resetSalesforceSessions();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.state.hang = true;
    const pending = readContactPart("ada", ["b@northwind.example"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await pending).status).toBe("slow");
  });
});

describe("a limit part way through", () => {
  it("keeps what was found and says when to try again", async () => {
    fake.state.limitWhenQueryHolds = "later.example";
    const part = await readProjectPart("ada", [
      "ada@northwind.example",
      "a@unknown-one.example",
      "b@unknown-two.example",
      "c@unknown-three.example",
      "d@later.example",
    ]);
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views).toHaveLength(1);
    expect(part.views[0].person?.name).toBe("Ada O'Neil");
    expect(part.retryAfterSeconds).toBe(120);
  });

  it("keeps the contact, account and deals when only the cases hit the limit", async () => {
    fake.state.limitWhenQueryHolds = "FROM Case";
    const part = await readContactPart("ada", ["ada@northwind.example"]);
    if (part.status !== "ok") throw new Error(part.status);
    const [view] = part.views;
    expect(view.person?.name).toBe("Ada O'Neil");
    expect(view.account?.name).toBe("Northwind Made-Up");
    expect(view.deals.map((d) => d.name)).toEqual(["Spring renewal"]);
    expect(view.cases).toEqual([]);
    expect(part.retryAfterSeconds).toBe(120);
  });

  it("keeps an address found in the same batch as the one that hit the limit", async () => {
    fake.state.limitWhenQueryHolds = "later.example";
    const part = await readProjectPart("ada", [
      "d@later.example",
      "ada@northwind.example",
    ]);
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views.map((v) => v.person?.name)).toEqual(["Ada O'Neil"]);
    expect(part.retryAfterSeconds).toBe(120);
  });

  it("is not partial when nothing was found before the limit", async () => {
    fake.state.limitWhenQueryHolds = "later.example";
    expect((await readProjectPart("ada", ["d@later.example"])).status).toBe(
      "busy",
    );
  });
});

describe("work past the limit", () => {
  it("aborts what is still running when the page gives up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.state.hang = true;
    const pending = readContactPart("ada", ["ada@northwind.example"]);
    await vi.advanceTimersByTimeAsync(6100);
    expect((await pending).status).toBe("slow");
    expect(fake.state.signals.length).toBeGreaterThan(0);
    expect(fake.state.signals.every((signal) => signal.aborted)).toBe(true);
    const calls = fake.state.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.state.calls.length).toBe(calls);
  });
});

describe("Salesforce failing for the whole org", () => {
  it.each([
    "API_DISABLED_FOR_ORG",
    "LOGIN_DURING_RESTRICTED_TIME",
  ])("shows the failure for %s, not nothing found", async (errorCode) => {
    fake.state.fail = { status: 403, errorCode };
    expect(
      (await readContactPart("ada", ["ada@northwind.example"])).status,
    ).toBe("error");
    expect(
      (await readProjectPart("ada", ["ada@northwind.example"])).status,
    ).toBe("error");
  });
});

describe("the Salesforce part of a project page", () => {
  const people = ["ada@northwind.example", "other@northwind.example"];

  it("lists each account once", async () => {
    const part = await readProjectPart("ada", people);
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views).toHaveLength(1);
  });

  it("shows every member only what their own link shows", async () => {
    const forAda = await readProjectPart("ada", people);
    const forBob = await readProjectPart("bob", people);
    if (forAda.status !== "ok" || forBob.status !== "ok") throw new Error("x");
    expect(forAda.views[0].deals[0].fields.Amount).toBe(12_000);
    expect(forBob.views[0].deals[0].fields).not.toHaveProperty("Amount");
    expect(forBob.views[0].cases).toEqual([]);
  });

  it("tells a member without a link to link, with no one else's data", async () => {
    await readProjectPart("ada", people);
    const part = await readProjectPart("nobody", people);
    expect(part).toEqual({ status: "not_linked" });
  });

  it("finds the customer even when many colleagues come first", async () => {
    const colleagues = Array.from(
      { length: 10 },
      (_, i) => `c${i}@mine.example`,
    );
    const part = await readProjectPart("ada", [
      ...colleagues,
      "ada@northwind.example",
    ]);
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views[0].account?.id).toBe("001A");
  });

  it("leaves out the person's own company", async () => {
    const part = await readProjectPart(
      "ada",
      ["x@northwind.example"],
      ["northwind.example"],
    );
    expect(part).toEqual({ status: "none" });
  });

  it("keeps what it found when Salesforce slows down part way", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = readProjectPart("ada", [
      "ada@northwind.example",
      "z@slow.example",
    ]);
    await vi.advanceTimersByTimeAsync(100);
    fake.state.hang = true;
    await vi.advanceTimersByTimeAsync(30_000);
    const part = await pending;
    expect(["ok", "slow"]).toContain(part.status);
  });

  it("shows at most five accounts", async () => {
    const part = await readProjectPart(
      "ada",
      Array.from({ length: 12 }, (_, i) => `p${i}@northwind.example`),
    );
    if (part.status !== "ok") throw new Error(part.status);
    expect(part.views.length).toBeLessThanOrEqual(5);
  });
});
