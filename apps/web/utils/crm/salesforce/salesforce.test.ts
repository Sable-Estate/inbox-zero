import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { encryptToken } from "@/utils/encryption";
import { createSalesforceClient } from "@/utils/crm/salesforce/client";
import {
  FAKE_INSTANCE,
  type FakePerson,
  createFakeSalesforce,
} from "@/utils/crm/salesforce/fake-salesforce";
import { clearCrmCache } from "@/utils/crm/cache";
import { resetSalesforceSessions } from "@/utils/crm/salesforce/api";
import {
  CrmBusyError,
  CrmReconnectError,
  CrmNotLinkedError,
} from "@/utils/crm/types";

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

type Row = {
  userId: string;
  isSandbox: boolean;
  instanceUrl: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  needsReconnect: boolean;
};

const ada: FakePerson = {
  accessToken: "tok-alpha-1111",
  refreshToken: "ref-alpha-1111",
  hiddenFields: [],
  refusedObjects: [],
};
const bob: FakePerson = {
  accessToken: "tok-bravo-2222",
  refreshToken: "ref-bravo-2222",
  hiddenFields: ["Contact.Phone", "Opportunity.Amount"],
  refusedObjects: ["Case"],
};

let rows: Map<string, Row>;
let fake: ReturnType<typeof createFakeSalesforce>;

function link(userId: string, person: FakePerson, expiresInMs = 3_600_000) {
  rows.set(userId, {
    userId,
    isSandbox: false,
    instanceUrl: FAKE_INSTANCE,
    accessToken: encryptToken(person.accessToken) as string,
    refreshToken: encryptToken(person.refreshToken) as string,
    expiresAt: new Date(Date.now() + expiresInMs),
    needsReconnect: false,
  });
}

beforeEach(() => {
  rows = new Map();
  fake = createFakeSalesforce({ ada, bob });
  vi.stubGlobal("fetch", fake.fetch);
  prisma.salesforceConnection.findUnique.mockImplementation(
    (async ({ where }: { where: { userId: string } }) =>
      rows.get(where.userId) ?? null) as never,
  );
  prisma.salesforceConnection.update.mockImplementation((async ({
    where,
    data,
  }: {
    where: { userId: string };
    data: Partial<Row>;
  }) => {
    const row = rows.get(where.userId) as Row;
    Object.assign(row, data);
    return row;
  }) as never);
  link("user-ada", ada);
  link("user-bob", bob);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearCrmCache();
  resetSalesforceSessions();
});

describe("person A's link never answers for person B", () => {
  it("keeps each person's rights, also from the cache", async () => {
    const forAda = createSalesforceClient("user-ada");
    const forBob = createSalesforceClient("user-bob");

    const first = await forAda.findByEmail("ada@northwind.example");
    expect(first[0].fields.Phone).toBe("000-0000");
    // Same question again: answered from Ada's cache, no new call.
    const callsBefore = fake.state.calls.length;
    await forAda.findByEmail("ada@northwind.example");
    expect(fake.state.calls.length).toBe(callsBefore);

    const second = await forBob.findByEmail("ada@northwind.example");
    expect(second[0].name).toBe("Ada O'Neil");
    expect(second[0].fields).not.toHaveProperty("Phone");
    const usedBobToken = fake.state.calls.some(
      (c) => c.token === bob.accessToken,
    );
    expect(usedBobToken).toBe(true);
  });

  it("a person without a link gets nothing, not another person's data", async () => {
    await createSalesforceClient("user-ada").findByEmail(
      "ada@northwind.example",
    );
    await expect(
      createSalesforceClient("user-nobody").findByEmail(
        "ada@northwind.example",
      ),
    ).rejects.toBeInstanceOf(CrmNotLinkedError);
  });
});

describe("rights inside Salesforce", () => {
  it("leaves out a hidden field without an error", async () => {
    const deals =
      await createSalesforceClient("user-bob").listOpenDeals("001A");
    expect(deals).toHaveLength(1);
    expect(deals[0].fields.StageName).toBe("Negotiation");
    expect(deals[0].fields).not.toHaveProperty("Amount");
    const full = await createSalesforceClient("user-ada").listOpenDeals("001A");
    expect(full[0].fields.Amount).toBe(12_000);
    expect(full[0].fields.CurrencyIsoCode).toBe("EUR");
  });

  it("leaves out a refused object without an error", async () => {
    expect(
      await createSalesforceClient("user-bob").listOpenCases("001A"),
    ).toEqual([]);
    expect(
      await createSalesforceClient("user-ada").listOpenCases("001A"),
    ).toHaveLength(1);
    const found = await createSalesforceClient("user-bob").search("late", [
      "case",
      "account",
    ]);
    expect(found).toEqual([]);
  });
});

describe("free text in queries", () => {
  it("finds a name with a quote and sends it escaped", async () => {
    const client = createSalesforceClient("user-ada");
    const found = await client.findByName("Ada O'Neil", ["contact"]);
    expect(found.map((r) => r.id)).toEqual(["003A"]);
    const sent = fake.state.calls.map((c) => c.query).join("\n");
    expect(sent).toContain("O\\'Neil");
  });

  it("does not let a name rewrite the query", async () => {
    const client = createSalesforceClient("user-ada");
    const found = await client.findByName("x' OR Name != '", ["contact"]);
    expect(found).toEqual([]);
  });

  it("cleans SOSL signs from searched words", async () => {
    const client = createSalesforceClient("user-ada");
    const found = await client.search("Northwind} & (Made-Up)", ["account"]);
    const sosl = fake.state.calls.find((c) => c.query?.startsWith("FIND"));
    expect(sosl?.query?.match(/\{/g)).toHaveLength(1);
    expect(sosl?.query?.match(/\{(.*)\}/)?.[1]).toBe("Northwind Made Up");
    expect(Array.isArray(found)).toBe(true);
  });

  it("reads one record", async () => {
    const record = await createSalesforceClient("user-ada").read(
      "contact",
      "003A",
    );
    expect(record?.url).toContain(`${FAKE_INSTANCE}/`);
    expect(record?.fields.Title).toBe("Buyer");
    expect(
      await createSalesforceClient("user-ada").read("contact", "003Z"),
    ).toBeNull();
  });
});

describe("instance address", () => {
  it("refuses a stored address outside Salesforce's domains", async () => {
    (rows.get("user-ada") as Row).instanceUrl = "https://evil.example";
    await expect(
      createSalesforceClient("user-ada").findByEmail("a@b.example"),
    ).rejects.toThrow();
    expect(fake.state.calls).toHaveLength(0);
  });
});

describe("tokens", () => {
  it("renews an expired token once for ten calls at the same time", async () => {
    // The stored token is out of date at Salesforce but looks valid here.
    fake.state.expire(ada.accessToken);
    const client = createSalesforceClient("user-ada");
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        client.findByEmail(`ada@northwind.example${i === 0 ? "" : ""}`),
      ),
    );
    expect(results.every((r) => r[0]?.id === "003A")).toBe(true);
    expect(fake.state.refreshCalls).toBe(1);
  });

  it("renews a token the row already knows is expired, once", async () => {
    link("user-ada", ada, -1000);
    const client = createSalesforceClient("user-ada");
    fake.state.expire(ada.accessToken);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        client.findByName(`Ada${" ".repeat(i)}`, ["contact"]),
      ),
    );
    expect(fake.state.refreshCalls).toBe(1);
  });

  it("asks to reconnect when the refresh is refused", async () => {
    fake.state.expire(ada.accessToken);
    fake.state.refuseRefresh = true;
    const client = createSalesforceClient("user-ada");
    await expect(
      client.findByEmail("ada@northwind.example"),
    ).rejects.toBeInstanceOf(CrmReconnectError);
    expect((rows.get("user-ada") as Row).needsReconnect).toBe(true);
    const callsBefore = fake.state.calls.length;
    await expect(client.findByEmail("other@x.example")).rejects.toBeInstanceOf(
      CrmReconnectError,
    );
    expect(fake.state.calls.length).toBe(callsBefore);
  });

  it("puts no token in a log line, an error or an answer", async () => {
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (m) =>
        vi.spyOn(console, m).mockImplementation((...a) => {
          lines.push(a.map(String).join(" "));
        }),
    );
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
    fake.state.expire(ada.accessToken);
    const client = createSalesforceClient("user-ada");
    const answer = await client.findByEmail("ada@northwind.example");
    fake.state.limit = 403;
    const error = await client.findByName("zzz", ["contact"]).catch((e) => e);
    for (const spy of spies) spy.mockRestore();
    write.mockRestore();
    const everything = JSON.stringify([lines, answer, String(error)]);
    for (const secret of [
      ada.accessToken,
      ada.refreshToken,
      "made-up-app-secret",
      "renewed-token",
    ]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("pauses a person's calls after a limit answer", async () => {
    const client = createSalesforceClient("user-ada");
    fake.state.limit = 403;
    await expect(client.findByName("a", ["contact"])).rejects.toBeInstanceOf(
      CrmBusyError,
    );
    fake.state.limit = null;
    const callsBefore = fake.state.calls.length;
    await expect(client.findByName("b", ["contact"])).rejects.toBeInstanceOf(
      CrmBusyError,
    );
    expect(fake.state.calls.length).toBe(callsBefore);
    // The other person is not paused.
    await expect(
      createSalesforceClient("user-bob").findByName("Ada", ["contact"]),
    ).resolves.toHaveLength(1);
  });

  it("pauses on a 429 with the time Salesforce names", async () => {
    fake.state.limit = 429;
    const error = await createSalesforceClient("user-ada")
      .findByName("a", ["contact"])
      .catch((e) => e);
    expect(error).toBeInstanceOf(CrmBusyError);
    expect(error.retryAfterSeconds).toBe(120);
  });
});

describe("a Salesforce that hangs", () => {
  it("gives up after the time limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.state.hang = true;
    const pending = createSalesforceClient("user-ada")
      .findByEmail("ada@northwind.example")
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("CrmSlowError");
  });
});
