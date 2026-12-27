import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { encryptToken } from "@/utils/encryption";
import { clearCrmCache } from "@/utils/crm/cache";
import { resetSalesforceSessions } from "@/utils/crm/salesforce/api";
import {
  FAKE_INSTANCE,
  type FakePerson,
  createFakeSalesforce,
} from "@/utils/crm/salesforce/fake-salesforce";
import { searchSalesforce } from "@/utils/crm/search";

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
  hiddenFields: ["Contact.Title"],
  refusedObjects: ["Case"],
};
let fake: ReturnType<typeof createFakeSalesforce>;
const rows = new Map<string, Record<string, unknown>>();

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

describe("search group Salesforce", () => {
  it("finds accounts, contacts, deals and cases by words", async () => {
    const kindsOf = async (words: string) => {
      const found = await searchSalesforce("ada", words);
      if (found.status !== "ok") throw new Error(found.status);
      return found.records.map((r) => r.kind);
    };
    expect(await kindsOf("northwind")).toEqual(["account", "contact"]);
    expect(await kindsOf("renewal")).toEqual(["deal"]);
    expect(await kindsOf("delivery")).toEqual(["case"]);
  });

  it("leaves out an object this person may not read", async () => {
    expect(await searchSalesforce("bob", "delivery")).toEqual({
      status: "none",
    });
    const found = await searchSalesforce("bob", "northwind");
    if (found.status !== "ok") throw new Error(found.status);
    expect(found.records[1].fields).not.toHaveProperty("Title");
  });

  it("is quiet when nothing is found or the person has no link", async () => {
    expect(await searchSalesforce("ada", "zzzz")).toEqual({ status: "none" });
    expect(await searchSalesforce("nobody", "northwind")).toEqual({
      status: "not_linked",
    });
  });

  it("names a refusal to answer", async () => {
    fake.state.limit = 429;
    expect((await searchSalesforce("ada", "northwind")).status).toBe("busy");
  });
});
