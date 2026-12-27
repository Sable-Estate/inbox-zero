// A made-up Salesforce org for tests: one org, people with different rights.
// It answers the few REST calls the client makes in the shapes Salesforce
// documents: error bodies are arrays of {message, errorCode}, OAuth errors are
// {error, error_description}, query answers carry done and nextRecordsUrl, and
// text that is not escaped is refused.
import { SALESFORCE_API_VERSION } from "@/utils/crm/salesforce/api-version";

type Row = Record<string, string | number | boolean | null>;

export type FakePerson = {
  accessToken: string;
  refreshToken: string;
  // Fields hidden from this person, as "Object.Field".
  hiddenFields: string[];
  refusedObjects: string[];
};

export const FAKE_INSTANCE = "https://made-up.my.salesforce.com";

const ROWS: Record<string, Row[]> = {
  Organization: [{ Id: "00DA", DefaultCurrencyIsoCode: "USD" }],
  Account: [
    {
      Id: "001A",
      Name: "Northwind Made-Up",
      Website: "https://northwind.example",
      Industry: "Retail",
      OwnerId: "005O",
      "Owner.Name": "Olive Owner",
    },
    {
      Id: "001B",
      Name: "Contoso Made-Up",
      Website: "https://notcontoso.example",
      Industry: "Retail",
      OwnerId: "005O",
      "Owner.Name": "Olive Owner",
    },
  ],
  Contact: [
    {
      Id: "003A",
      Name: "Ada O'Neil",
      Email: "ada@northwind.example",
      Title: "Buyer",
      Phone: "000-0000",
      AccountId: "001A",
      OwnerId: "005O",
      "Owner.Name": "Olive Owner",
    },
  ],
  Lead: [
    {
      Id: "00QA",
      Name: "Lee Lead",
      Email: "lee@leads.example",
      Company: "Leads Made-Up",
      Status: "Open",
      OwnerId: "005O",
      "Owner.Name": "Olive Owner",
    },
  ],
  Opportunity: [
    {
      Id: "006A",
      Name: "Spring renewal",
      StageName: "Negotiation",
      Amount: 12_000,
      CurrencyIsoCode: "EUR",
      CloseDate: "2027-03-01",
      IsClosed: false,
      AccountId: "001A",
      OwnerId: "005O",
      "Owner.Name": "Olive Owner",
    },
    {
      Id: "006B",
      Name: "Old deal",
      StageName: "Closed Won",
      Amount: 5,
      CurrencyIsoCode: "EUR",
      CloseDate: "2025-01-01",
      IsClosed: true,
      AccountId: "001A",
      OwnerId: "005O",
      "Owner.Name": "Olive Owner",
    },
  ],
  Case: [
    {
      Id: "500A",
      CaseNumber: "00001",
      Subject: "Late delivery",
      Status: "Working",
      IsClosed: false,
      AccountId: "001A",
      OwnerId: "005O",
      "Owner.Name": "Olive Owner",
    },
  ],
};

export function createFakeSalesforce(people: Record<string, FakePerson>) {
  // access token → person key; a renewed token replaces the old one
  const validTokens = new Map<string, string>();
  const refreshTokens = new Map<string, string>();
  for (const [key, person] of Object.entries(people)) {
    validTokens.set(person.accessToken, key);
    refreshTokens.set(person.refreshToken, key);
  }
  const state = {
    refreshCalls: 0,
    refuseRefresh: false as boolean | string,
    rotateRefresh: false,
    alwaysUnauthorized: false,
    limit: null as null | 403 | 429,
    hang: false,
    // An answer every API call gets, whatever it asks.
    fail: null as null | { status: number; errorCode: string },
    // The same, but only for queries and searches.
    failQuery: null as null | { status: number; errorCode: string },
    // Records per page; more than this makes done false with nextRecordsUrl.
    pageSize: null as number | null,
    // How many revoke calls answer 503 before one succeeds.
    revokeFailures: 0,
    revokeCalls: [] as string[],
    // Answers 429 to a call whose query holds this text.
    limitWhenQueryHolds: null as string | null,
    signals: [] as AbortSignal[],
    redirectTo: null as string | null,
    calls: [] as { url: string; path: string; token: string; query?: string }[],
    expire(accessToken: string) {
      validTokens.delete(accessToken);
    },
    // What another server does when it renews first: the old refresh token
    // stops working and a new pair is valid.
    rotateRefreshToken(oldRefreshToken: string) {
      const key = refreshTokens.get(oldRefreshToken) as string;
      refreshTokens.delete(oldRefreshToken);
      const refreshToken = `rotated-elsewhere-${++counter}`;
      const accessToken = `renewed-elsewhere-${counter}`;
      refreshTokens.set(refreshToken, key);
      validTokens.set(accessToken, key);
      return { accessToken, refreshToken };
    },
  };
  let counter = 0;

  const json = (status: number, body: unknown, headers: HeadersInit = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  const fetchFake: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const signal = init?.signal;
    if (signal) state.signals.push(signal);
    if (state.hang) {
      await new Promise((_, reject) =>
        signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      );
    }

    if (url.pathname === "/services/oauth2/token") {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (body.get("grant_type") === "refresh_token") {
        state.refreshCalls++;
        await Promise.resolve();
        const key = refreshTokens.get(body.get("refresh_token") ?? "");
        if (state.refuseRefresh || !key) {
          const error =
            typeof state.refuseRefresh === "string"
              ? state.refuseRefresh
              : "invalid_grant";
          return json(400, { error, error_description: "made-up reason" });
        }
        const next = `renewed-token-${++counter}`;
        validTokens.set(next, key);
        if (state.rotateRefresh) {
          const rotated = `rotated-refresh-${counter}`;
          refreshTokens.delete(body.get("refresh_token") ?? "");
          refreshTokens.set(rotated, key);
          return json(200, {
            ...tokenAnswer(next),
            refresh_token: rotated,
          });
        }
        return json(200, tokenAnswer(next));
      }
      if (body.get("grant_type") === "authorization_code") {
        return json(200, {
          ...tokenAnswer("code-access-token"),
          refresh_token: "code-refresh-token",
        });
      }
    }
    if (url.pathname === "/services/oauth2/revoke") {
      state.revokeCalls.push(
        new URLSearchParams(String(init?.body)).get("token") ?? "",
      );
      if (state.revokeFailures > 0) {
        state.revokeFailures--;
        return new Response("busy", { status: 503 });
      }
      return new Response(null, { status: 200 });
    }

    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const token = auth.replace(/^Bearer /, "");
    state.calls.push({
      url: url.toString(),
      path: url.pathname,
      token,
      query: url.searchParams.get("q") ?? undefined,
    });
    if (state.redirectTo && url.origin === FAKE_INSTANCE) {
      // Like fetch: a redirect is followed, with the same headers, unless the
      // caller asked to handle it.
      if (init?.redirect !== "manual") {
        return fetchFake(state.redirectTo, init);
      }
      return new Response(null, {
        status: 302,
        headers: { location: state.redirectTo },
      });
    }
    const key = validTokens.get(token);
    if (!key || state.alwaysUnauthorized) {
      return json(401, [{ errorCode: "INVALID_SESSION_ID", message: "x" }]);
    }
    const person = people[key];
    const text = url.searchParams.get("q") ?? "";
    if (state.limitWhenQueryHolds && text.includes(state.limitWhenQueryHolds)) {
      return json(429, [], { "retry-after": "120" });
    }
    if (state.fail) {
      return json(state.fail.status, [
        { message: "made-up refusal", errorCode: state.fail.errorCode },
      ]);
    }
    if (state.failQuery && /\/(query|search)$/.test(url.pathname)) {
      return json(state.failQuery.status, [
        { message: "made-up refusal", errorCode: state.failQuery.errorCode },
      ]);
    }
    if (state.limit === 429) return json(429, [], { "retry-after": "120" });
    if (state.limit === 403) {
      return json(403, [{ errorCode: "REQUEST_LIMIT_EXCEEDED", message: "x" }]);
    }

    const prefix = `/services/data/${SALESFORCE_API_VERSION}`;
    const describe = url.pathname.match(
      new RegExp(`^${prefix}/sobjects/(\\w+)/describe$`),
    );
    if (describe) {
      const object = describe[1];
      if (person.refusedObjects.includes(object)) {
        return json(404, [
          {
            message: "The requested resource does not exist",
            errorCode: "NOT_FOUND",
          },
        ]);
      }
      return json(200, {
        fields: visibleFields(person, object).map((name) => ({ name })),
      });
    }

    if (url.pathname === `${prefix}/query`) {
      return query(
        person,
        url.searchParams.get("q") ?? "",
        json,
        state.pageSize,
        prefix,
      );
    }
    if (url.pathname.startsWith(`${prefix}/query/`)) {
      return json(200, { totalSize: 0, done: true, records: [] });
    }
    if (url.pathname === `${prefix}/search`) {
      return search(person, url.searchParams.get("q") ?? "", json);
    }
    const record = url.pathname.match(
      new RegExp(`^${prefix}/sobjects/(\\w+)/(\\w+)$`),
    );
    if (record) {
      const [, object, id] = record;
      if (person.refusedObjects.includes(object)) {
        return json(403, [{ errorCode: "INSUFFICIENT_ACCESS", message: "x" }]);
      }
      const row = (ROWS[object] ?? []).find((r) => r.Id === id);
      if (!row) return json(404, [{ errorCode: "NOT_FOUND", message: "x" }]);
      return json(200, shapeRow(person, object, row, allFields(object)));
    }
    return json(404, []);
  };

  return { fetch: fetchFake, state, rows: ROWS };
}

function tokenAnswer(accessToken: string) {
  return {
    access_token: accessToken,
    scope: "api refresh_token",
    instance_url: FAKE_INSTANCE,
    id: "https://login.salesforce.com/id/00DMADEUP/005MADEUP",
    token_type: "Bearer",
    issued_at: "1798362000000",
    signature: "made-up-signature",
  };
}

function allFields(object: string): string[] {
  const keys = new Set<string>();
  for (const row of ROWS[object] ?? []) {
    for (const key of Object.keys(row)) if (!key.includes(".")) keys.add(key);
  }
  return [...keys];
}

function visibleFields(person: FakePerson, object: string) {
  return allFields(object).filter(
    (f) => !person.hiddenFields.includes(`${object}.${f}`),
  );
}

function shapeRow(
  person: FakePerson,
  object: string,
  row: Row,
  wanted: string[],
): Row {
  const out: Row = {};
  for (const field of wanted) {
    if (field.includes(".")) {
      if (row[field] !== undefined) out.Owner = { Name: row[field] } as never;
      continue;
    }
    if (person.hiddenFields.includes(`${object}.${field}`)) continue;
    if (field in row) out[field] = row[field];
  }
  return out;
}

function unquote(literal: string) {
  return literal.replace(/\\(.)/g, "$1");
}

function query(
  person: FakePerson,
  soql: string,
  json: (status: number, body: unknown) => Response,
  pageSize: number | null,
  prefix: string,
) {
  const match = soql.match(
    /^SELECT (.+?) FROM (\w+)(?: WHERE (.*?))?(?: ORDER BY .*?)?(?: LIMIT \d+)?$/,
  );
  if (!match)
    return json(400, [{ errorCode: "MALFORMED_QUERY", message: "x" }]);
  const [, fieldList, object, where] = match;
  if (person.refusedObjects.includes(object)) {
    return json(400, [
      {
        message: `\nFROM ${object}\n     ^\nERROR at Row:1:Column:1\nsObject type '${object}' is not supported.`,
        errorCode: "INVALID_TYPE",
      },
    ]);
  }
  const fields = fieldList.split(", ");
  const visible = visibleFields(person, object);
  for (const field of fields) {
    const base = field.split(".")[0] === "Owner" ? "OwnerId" : field;
    if (!visible.includes(base)) {
      return json(400, [{ errorCode: "INVALID_FIELD", message: "x" }]);
    }
  }
  let rows = ROWS[object] ?? [];
  const literal = "((?:[^'\\\\]|\\\\.)*)";
  for (const clause of (where ?? "").split(" AND ").filter(Boolean)) {
    const next = applyClause(rows, clause, literal);
    if (!next) {
      return json(400, [{ errorCode: "MALFORMED_QUERY", message: "x" }]);
    }
    rows = next;
  }
  const all = rows.map((r) => shapeRow(person, object, r, fields));
  const records = pageSize ? all.slice(0, pageSize) : all;
  if (pageSize && all.length > pageSize) {
    return json(200, {
      totalSize: all.length,
      done: false,
      nextRecordsUrl: `${prefix}/query/01gMADEUP-${pageSize}`,
      records,
    });
  }
  return json(200, { totalSize: records.length, done: true, records });
}

function search(
  person: FakePerson,
  sosl: string,
  json: (status: number, body: unknown) => Response,
) {
  const m = sosl.match(
    /^FIND \{([^{}]*)\} IN ALL FIELDS RETURNING (.+) LIMIT \d+$/,
  );
  if (!m || !soslTermsAreValid(m[1])) {
    return json(400, [{ errorCode: "MALFORMED_SEARCH", message: "x" }]);
  }
  const words = m[1].replace(/"/g, "").toLowerCase();
  const searchRecords: Row[] = [];
  for (const part of m[2].split(/\), /)) {
    const [object, fieldList] = part.replace(/\)$/, "").split("(");
    if (person.refusedObjects.includes(object)) continue;
    const fields = fieldList.split(", ");
    for (const row of ROWS[object] ?? []) {
      const text = Object.values(row).join(" ").toLowerCase();
      if (words && text.includes(words)) {
        searchRecords.push({
          attributes: { type: object },
          ...shapeRow(person, object, row, fields),
        } as unknown as Row);
      }
    }
  }
  return json(200, { searchRecords });
}

// Reserved signs must be escaped, and AND, OR and NOT are operators unless
// quoted: one at either end, or two in a row, is a malformed search.
function soslTermsAreValid(text: string) {
  const unquoted = text.replace(/"[^"]*"/g, "q");
  if (/[\\&|!(){}[\]^~*:+"'?-]/.test(unquoted)) return false;
  const tokens = unquoted.split(/\s+/).filter(Boolean);
  const isOperator = (t: string) => t === "AND" || t === "OR" || t === "NOT";
  if (!tokens.length) return false;
  if (isOperator(tokens[0]) && tokens[0] !== "NOT") return false;
  if (isOperator(tokens[tokens.length - 1])) return false;
  return tokens.every((t, i) => !(isOperator(t) && isOperator(tokens[i + 1])));
}

function applyClause(rows: Row[], clause: string, literal: string) {
  const email = clause.match(new RegExp(`^Email = '${literal}'$`));
  // Salesforce accepts \_ and \% only inside LIKE.
  if (email && /\\[_%]/.test(email[1])) return null;
  if (email) return rows.filter((r) => r.Email === unquote(email[1]));
  const name = clause.match(new RegExp(`^Name LIKE '%${literal}%'$`));
  if (name) {
    const v = unquote(name[1]).toLowerCase();
    return rows.filter((r) => String(r.Name).toLowerCase().includes(v));
  }
  const site = clause.match(new RegExp(`^Website LIKE '%${literal}%'$`));
  if (site) {
    const v = unquote(site[1]);
    return rows.filter((r) => String(r.Website ?? "").includes(v));
  }
  const account = clause.match(new RegExp(`^AccountId = '${literal}'$`));
  if (account && /\\[_%]/.test(account[1])) return null;
  if (account) return rows.filter((r) => r.AccountId === unquote(account[1]));
  if (clause === "IsClosed = false")
    return rows.filter((r) => r.IsClosed === false);
  return null;
}
