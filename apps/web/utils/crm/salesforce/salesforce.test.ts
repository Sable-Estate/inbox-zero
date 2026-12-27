import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { decryptToken, encryptToken } from "@/utils/encryption";
import { createSalesforceClient } from "@/utils/crm/salesforce/client";
import {
  FAKE_INSTANCE,
  type FakePerson,
  createFakeSalesforce,
} from "@/__tests__/helpers/fake-salesforce";
import { clearCrmCache } from "@/utils/crm/cache";
import {
  SalesforceHttpError,
  resetSalesforceSessions,
} from "@/utils/crm/salesforce/api";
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
  id: string;
  updatedAt: Date;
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
const cara: FakePerson = {
  accessToken: "tok-charlie-3333",
  refreshToken: "ref-charlie-3333",
  hiddenFields: ["Opportunity.CurrencyIsoCode"],
  refusedObjects: [],
};
const bob: FakePerson = {
  accessToken: "tok-bravo-2222",
  refreshToken: "ref-bravo-2222",
  hiddenFields: ["Contact.Phone", "Opportunity.Amount"],
  refusedObjects: ["Case"],
};

// Ten different questions that all find Ada, so none is answered from the cache.
const TEN_NAMES = [
  "Ada",
  "da O",
  "a O'",
  "O'N",
  "'Ne",
  "Nei",
  "eil",
  "il",
  "Ada O'Neil",
  "ada o'neil",
];

let rows: Map<string, Row>;
let fake: ReturnType<typeof createFakeSalesforce>;

function sentContactQueries() {
  return new Set(
    fake.state.calls
      .map((c) => c.query)
      .filter((q): q is string => Boolean(q?.includes("FROM Contact"))),
  );
}

function link(userId: string, person: FakePerson, expiresInMs = 3_600_000) {
  rows.set(userId, {
    id: `link-${userId}`,
    updatedAt: new Date("2026-12-27T10:00:00Z"),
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
  fake = createFakeSalesforce({ ada, bob, cara });
  vi.stubGlobal("fetch", fake.fetch);
  prisma.salesforceConnection.findUnique.mockImplementation(
    (async ({ where }: { where: { userId: string } }) =>
      (rows.get(where.userId) && { ...rows.get(where.userId) }) ??
      null) as never,
  );
  prisma.salesforceConnection.updateMany.mockImplementation((async ({
    where,
    data,
  }: {
    where: { userId: string; refreshToken?: string };
    data: Partial<Row>;
  }) => {
    const row = rows.get(where.userId);
    if (
      !row ||
      (where.refreshToken && row.refreshToken !== where.refreshToken)
    ) {
      return { count: 0 };
    }
    Object.assign(row, data, { updatedAt: new Date() });
    return { count: 1 };
  }) as never);
  link("user-ada", ada);
  link("user-bob", bob);
  link("user-cara", cara);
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

describe("Salesforce's error codes", () => {
  it.each([
    [403, "API_DISABLED_FOR_ORG", false],
    [403, "LOGIN_DURING_RESTRICTED_TIME", false],
    [403, "IP_RESTRICTED", false],
    // The object itself describes fine; only the query is refused.
    [404, "NOT_FOUND", true],
    [400, "MALFORMED_QUERY", true],
  ])("does not read %s %s as nothing found", async (status, errorCode, onlyQueries) => {
    if (onlyQueries) fake.state.failQuery = { status, errorCode };
    else fake.state.fail = { status, errorCode };
    const client = createSalesforceClient("user-ada");
    const error = await client
      .findByEmail("ada@northwind.example")
      .catch((e) => e);
    expect(error).toBeInstanceOf(SalesforceHttpError);
    expect((error as SalesforceHttpError).code).toBe(errorCode);
  });

  it("does not read an unlisted code on one record as not there", async () => {
    fake.state.fail = { status: 403, errorCode: "API_DISABLED_FOR_ORG" };
    await expect(
      createSalesforceClient("user-ada").read("contact", "003A"),
    ).rejects.toBeInstanceOf(SalesforceHttpError);
  });

  it("leaves out an object whose query answers INVALID_TYPE", async () => {
    fake.state.failQuery = { status: 400, errorCode: "INVALID_TYPE" };
    expect(
      await createSalesforceClient("user-ada").listOpenCases("001A"),
    ).toEqual([]);
    expect(fake.state.calls.some((c) => c.query?.includes("FROM Case"))).toBe(
      true,
    );
  });

  it("leaves out an object that describes as not found to this person", async () => {
    expect(
      await createSalesforceClient("user-bob").listOpenCases("001A"),
    ).toEqual([]);
    expect(fake.state.calls.some((c) => c.query?.includes("FROM Case"))).toBe(
      false,
    );
  });

  it("tells a missing right for an object from a failing one", async () => {
    fake.state.fail = { status: 403, errorCode: "INSUFFICIENT_ACCESS" };
    expect(
      await createSalesforceClient("user-ada").listOpenCases("001A"),
    ).toEqual([]);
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

  it.each([
    ["OR", '{"OR"}'],
    ["NOT", '{"NOT"}'],
    ["AND", '{"AND"}'],
    ["Northwind AND", '{Northwind "AND"}'],
    ["NOT Northwind", '{"NOT" Northwind}'],
    ["or and not", '{"or" "and" "not"}'],
  ])("searches for %s as plain words, not operators", async (words, sent) => {
    const client = createSalesforceClient("user-ada");
    await expect(client.search(words, ["account"])).resolves.toBeInstanceOf(
      Array,
    );
    const sosl = fake.state.calls.find((c) => c.query?.startsWith("FIND"));
    expect(sosl?.query).toContain(sent);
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

describe("answers in several pages", () => {
  it("uses the first page and follows nothing, as every query is limited", async () => {
    fake.state.pageSize = 1;
    const found = await createSalesforceClient("user-ada").findByName(
      "Made-Up",
      ["account"],
    );
    expect(found).toHaveLength(1);
    expect(fake.state.calls.some((c) => c.path.includes("/query/"))).toBe(
      false,
    );
  });
});

describe("redirects", () => {
  it("does not follow one, so the token never goes elsewhere", async () => {
    fake.state.redirectTo = "https://elsewhere.example/collect";
    await expect(
      createSalesforceClient("user-ada").findByEmail("ada@northwind.example"),
    ).rejects.toBeInstanceOf(SalesforceHttpError);
    expect(
      fake.state.calls.filter((c) => !c.url.startsWith(FAKE_INSTANCE)),
    ).toEqual([]);
  });
});

describe("tokens", () => {
  it("renews an expired token once for ten calls at the same time", async () => {
    // The stored token is out of date at Salesforce but looks valid here.
    fake.state.expire(ada.accessToken);
    const client = createSalesforceClient("user-ada");
    const results = await Promise.all(
      TEN_NAMES.map((name) => client.findByName(name, ["contact"])),
    );
    expect(results.every((r) => r[0]?.id === "003A")).toBe(true);
    expect(fake.state.refreshCalls).toBe(1);
    expect(sentContactQueries().size).toBe(10);
  });

  it("renews a token the row already knows is expired, once", async () => {
    link("user-ada", ada, -1000);
    const client = createSalesforceClient("user-ada");
    fake.state.expire(ada.accessToken);
    const results = await Promise.all(
      TEN_NAMES.map((name) => client.findByName(name, ["contact"])),
    );
    expect(results.every((r) => r[0]?.id === "003A")).toBe(true);
    expect(fake.state.refreshCalls).toBe(1);
    expect(sentContactQueries().size).toBe(10);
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

  it("clears a lost-link mark another server set during a good renewal", async () => {
    link("user-ada", ada, -1000);
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("/oauth2/token")) {
        // The other server was refused and marked the link before this write.
        (rows.get("user-ada") as Row).needsReconnect = true;
      }
      return fake.fetch(input, init);
    }) as typeof fetch);
    await createSalesforceClient("user-ada")
      .findByEmail("ada@northwind.example")
      .catch(() => undefined);
    expect((rows.get("user-ada") as Row).needsReconnect).toBe(false);
  });

  it("uses the refresh token another server stored meanwhile", async () => {
    link("user-ada", ada, -1000);
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("/oauth2/token") && !fake.state.refreshCalls) {
        // The other server renews between our read and our request.
        const next = fake.state.rotateRefreshToken(ada.refreshToken);
        const row = rows.get("user-ada") as Row;
        row.accessToken = encryptToken(next.accessToken) as string;
        row.refreshToken = encryptToken(next.refreshToken) as string;
        row.expiresAt = new Date(Date.now() - 1000);
      }
      return fake.fetch(input, init);
    }) as typeof fetch);
    await expect(
      createSalesforceClient("user-ada").findByEmail("ada@northwind.example"),
    ).resolves.toHaveLength(1);
    expect((rows.get("user-ada") as Row).needsReconnect).toBe(false);
  });

  it("puts no token in a log line, an error or an answer", async () => {
    // The real logger writes through console; read what it writes.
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
    // A pause and a refused renewal are the two things Salesforce's part logs.
    fake.state.limit = 403;
    const error = await client.findByName("zzz", ["contact"]).catch((e) => e);
    fake.state.limit = null;
    link("user-bob", bob, -1000);
    fake.state.refuseRefresh = true;
    const refused = await createSalesforceClient("user-bob")
      .findByName("Ada", ["contact"])
      .catch((e) => e);
    for (const spy of spies) spy.mockRestore();
    write.mockRestore();

    expect(error).toBeInstanceOf(CrmBusyError);
    expect(refused).toBeInstanceOf(CrmReconnectError);
    const logged = lines.filter((line) => line.includes("[salesforce]"));
    expect(logged.length).toBeGreaterThanOrEqual(2);
    const everything = JSON.stringify([lines, answer, String(error)]);
    for (const secret of [
      ada.accessToken,
      ada.refreshToken,
      bob.accessToken,
      bob.refreshToken,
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

describe("repairs found in review", () => {
  it("looks up an address with an underscore", async () => {
    await expect(
      createSalesforceClient("user-ada").findByEmail("john_doe@x.example"),
    ).resolves.toEqual([]);
  });

  it("never serves cached data after the link is gone or made again", async () => {
    const client = createSalesforceClient("user-ada");
    await client.findByEmail("ada@northwind.example");
    const row = rows.get("user-ada") as Row;
    rows.delete("user-ada");
    await expect(
      client.findByEmail("ada@northwind.example"),
    ).rejects.toBeInstanceOf(CrmNotLinkedError);
    rows.set("user-ada", { ...row, id: "link-new" });
    const callsBefore = fake.state.calls.length;
    await client.findByEmail("ada@northwind.example");
    expect(fake.state.calls.length).toBeGreaterThan(callsBefore);
  });

  it("does not overwrite a link made while a renewal was running", async () => {
    link("user-ada", ada, -1000);
    const newLinkToken = encryptToken("brand-new-link-token") as string;
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) => {
      const response = await fake.fetch(input, init);
      if (String(input).includes("/oauth2/token")) {
        const row = rows.get("user-ada") as Row;
        row.accessToken = newLinkToken;
        row.refreshToken = encryptToken("brand-new-refresh") as string;
        row.expiresAt = new Date(Date.now() + 3_600_000);
      }
      return response;
    }) as typeof fetch);
    await createSalesforceClient("user-ada")
      .findByEmail("ada@northwind.example")
      .catch(() => undefined);
    expect((rows.get("user-ada") as Row).accessToken).toBe(newLinkToken);
  });

  it("keeps a refresh token Salesforce rotated", async () => {
    fake.state.rotateRefresh = true;
    link("user-ada", ada, -1000);
    const client = createSalesforceClient("user-ada");
    await client.findByEmail("ada@northwind.example");
    const row = rows.get("user-ada") as Row;
    expect(decryptToken(row.refreshToken)).toBe("rotated-refresh-1");
    // The old refresh token is dead now; a second renewal needs the new one.
    row.expiresAt = new Date(Date.now() - 1000);
    clearCrmCache();
    await expect(client.findByEmail("other@x.example")).resolves.toEqual([]);
    expect(fake.state.refreshCalls).toBe(2);
    expect(row.needsReconnect).toBe(false);
  });

  it("does not sign anyone out when the app's own secret is wrong", async () => {
    link("user-ada", ada, -1000);
    fake.state.refuseRefresh = "invalid_client";
    await expect(
      createSalesforceClient("user-ada").findByEmail("ada@northwind.example"),
    ).rejects.toThrow();
    expect((rows.get("user-ada") as Row).needsReconnect).toBe(false);
  });

  it("marks the link lost when a fresh token is refused too", async () => {
    fake.state.alwaysUnauthorized = true;
    await expect(
      createSalesforceClient("user-ada").findByEmail("ada@northwind.example"),
    ).rejects.toBeInstanceOf(CrmReconnectError);
    expect((rows.get("user-ada") as Row).needsReconnect).toBe(true);
  });

  it("matches a domain only on the site itself", async () => {
    const client = createSalesforceClient("user-ada");
    expect(
      (await client.findAccountsByDomain("northwind.example")).map((a) => a.id),
    ).toEqual(["001A"]);
    expect(await client.findAccountsByDomain("contoso.example")).toEqual([]);
  });

  it("gives deals the org's currency when Salesforce leaves it off", async () => {
    const deals =
      await createSalesforceClient("user-cara").listOpenDeals("001A");
    expect(deals[0].fields.CurrencyIsoCode).toBe("USD");
  });

  it("does not ask Salesforce to search for symbols alone", async () => {
    const found = await createSalesforceClient("user-ada").search("& ( )", [
      "account",
    ]);
    expect(found).toEqual([]);
    expect(fake.state.calls.some((c) => c.path.endsWith("/search"))).toBe(
      false,
    );
  });
});
