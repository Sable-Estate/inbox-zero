import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { encryptToken } from "@/utils/encryption";
import { clearCrmCache } from "@/utils/crm/cache";
import { findInSalesforce } from "@/utils/crm/find";
import { resetSalesforceSessions } from "@/utils/crm/salesforce/api";
import {
  FAKE_INSTANCE,
  type FakePerson,
  createFakeSalesforce,
} from "@/__tests__/helpers/fake-salesforce";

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
  accessToken: "tok-a-secret-value",
  refreshToken: "ref-a-secret-value",
  hiddenFields: [],
  refusedObjects: [],
};
const bob: FakePerson = {
  accessToken: "tok-b",
  refreshToken: "ref-b",
  hiddenFields: ["Opportunity.Amount"],
  refusedObjects: ["Case"],
};
const rows = new Map<string, Record<string, unknown>>();

let fake: ReturnType<typeof createFakeSalesforce>;

beforeEach(() => {
  rows.clear();
  fake = createFakeSalesforce({ ada, bob });
  vi.stubGlobal("fetch", fake.fetch);
  for (const [id, person] of [
    ["ada", ada],
    ["bob", bob],
  ] as const) {
    rows.set(id, {
      id: `link-${id}`,
      updatedAt: new Date("2026-12-27T10:00:00Z"),
      userId: id,
      isSandbox: false,
      instanceUrl: FAKE_INSTANCE,
      accessToken: encryptToken(person.accessToken),
      refreshToken: encryptToken(person.refreshToken),
      expiresAt: new Date(Date.now() + 3_600_000),
      needsReconnect: false,
    });
  }
  prisma.salesforceConnection.findUnique.mockImplementation(
    (async ({ where }: { where: { userId: string } }) =>
      rows.get(where.userId) ?? null) as never,
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearCrmCache();
  resetSalesforceSessions();
});

describe("find_in_salesforce", () => {
  it("finds by email address, with the account and open deals", async () => {
    const found = await findInSalesforce("ada", "ada@northwind.example");
    if (found.status !== "ok") throw new Error(found.status);
    expect(found.matchedBy).toBe("email");
    expect(found.records.map((r) => r.kind)).toEqual([
      "contact",
      "account",
      "deal",
      "case",
    ]);
  });

  it("says when to try again after a pause part way, keeping what it found", async () => {
    fake.state.limitWhenQueryHolds = "FROM Case";
    const found = await findInSalesforce("ada", "ada@northwind.example");
    if (found.status !== "ok") throw new Error(found.status);
    expect(found.retryAfterSeconds).toBe(120);
    expect(found.records.map((r) => r.kind)).toEqual([
      "contact",
      "account",
      "deal",
    ]);
  });

  it("finds an account by domain and says it is by domain", async () => {
    const found = await findInSalesforce("ada", "northwind.example");
    if (found.status !== "ok") throw new Error(found.status);
    expect(found.matchedBy).toBe("domain");
    expect(found.records[0].kind).toBe("account");
  });

  it("finds by words", async () => {
    const found = await findInSalesforce("ada", "spring renewal");
    if (found.status !== "ok") throw new Error(found.status);
    expect(found.matchedBy).toBe("words");
    expect(found.records[0].name).toBe("Spring renewal");
  });

  it("answers for the asking person's rights only", async () => {
    const found = await findInSalesforce("bob", "ada@northwind.example");
    if (found.status !== "ok") throw new Error(found.status);
    const deal = found.records.find((r) => r.kind === "deal");
    expect(deal?.fields).not.toHaveProperty("Amount");
    expect(found.records.some((r) => r.kind === "case")).toBe(false);
  });

  it("holds no token in the answer", async () => {
    const found = await findInSalesforce("ada", "ada@northwind.example");
    const text = JSON.stringify(found);
    expect(text).not.toContain(ada.accessToken);
    expect(text).not.toContain(ada.refreshToken);
    expect(text).not.toContain("made-up-app-secret");
  });

  it("says when there is no link", async () => {
    expect(await findInSalesforce("nobody", "x@y.example")).toEqual({
      status: "not_linked",
    });
  });
});
