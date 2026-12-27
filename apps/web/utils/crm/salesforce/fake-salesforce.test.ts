import { describe, expect, it } from "vitest";
import { SALESFORCE_API_VERSION } from "@/utils/crm/salesforce/api-version";
import {
  FAKE_INSTANCE,
  createFakeSalesforce,
} from "@/__tests__/helpers/fake-salesforce";

const person = {
  accessToken: "tok-fake",
  refreshToken: "ref-fake",
  hiddenFields: [],
  refusedObjects: [],
};

function api(
  path: string,
  q: string,
  fake: ReturnType<typeof createFakeSalesforce>,
) {
  const url = new URL(
    `/services/data/${SALESFORCE_API_VERSION}${path}`,
    FAKE_INSTANCE,
  );
  url.searchParams.set("q", q);
  return fake.fetch(url, { headers: { authorization: "Bearer tok-fake" } });
}

describe("the made-up Salesforce", () => {
  it("refuses unescaped quotes the way Salesforce does", async () => {
    const fake = createFakeSalesforce({ p: person });
    const response = await api(
      "/query",
      "SELECT Id FROM Contact WHERE Name LIKE '%O'Neil%' LIMIT 10",
      fake,
    );
    expect(response.status).toBe(400);
    expect((await response.json())[0].errorCode).toBe("MALFORMED_QUERY");
  });

  it("refuses a search with a bare operator or an unescaped sign", async () => {
    const fake = createFakeSalesforce({ p: person });
    for (const words of ["OR", "Acme AND", "Acme & Sons", 'Acme "']) {
      const response = await api(
        "/search",
        `FIND {${words}} IN ALL FIELDS RETURNING Account(Id) LIMIT 10`,
        fake,
      );
      expect(response.status, words).toBe(400);
    }
    const quoted = await api(
      "/search",
      'FIND {Acme "AND" Sons} IN ALL FIELDS RETURNING Account(Id) LIMIT 10',
      fake,
    );
    expect(quoted.status).toBe(200);
  });

  it("answers a long list in pages", async () => {
    const fake = createFakeSalesforce({ p: person });
    fake.state.pageSize = 1;
    const response = await api(
      "/query",
      "SELECT Id FROM Account LIMIT 10",
      fake,
    );
    const body = await response.json();
    expect(body.done).toBe(false);
    expect(body.records).toHaveLength(1);
    expect(body.totalSize).toBe(2);
    expect(body.nextRecordsUrl).toMatch(/^\/services\/data\/v[\d.]+\/query\//);
  });

  it("answers the token request with the documented fields", async () => {
    const fake = createFakeSalesforce({});
    const response = await fake.fetch(
      `${FAKE_INSTANCE}/services/oauth2/token`,
      {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code" }),
      },
    );
    const body = await response.json();
    expect(body).toMatchObject({
      token_type: "Bearer",
      scope: "api refresh_token",
      instance_url: FAKE_INSTANCE,
    });
    for (const field of ["id", "issued_at", "signature", "access_token"]) {
      expect(body[field]).toBeTruthy();
    }
  });

  it("refuses an object the person has no right to with INVALID_TYPE", async () => {
    const fake = createFakeSalesforce({
      p: { ...person, refusedObjects: ["Case"] },
    });
    const response = await api("/query", "SELECT Id FROM Case LIMIT 10", fake);
    expect(response.status).toBe(400);
    expect((await response.json())[0].errorCode).toBe("INVALID_TYPE");
  });
});
