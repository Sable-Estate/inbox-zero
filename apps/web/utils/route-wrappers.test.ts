import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/utils/auth";
import { createEmailProvider } from "@/utils/email/provider";
import { hashApiKey } from "@/utils/api-key";
import {
  withAdmin,
  withAuth,
  withEmailAccount,
  withEmailProvider,
  type NextHandler,
} from "@/utils/middleware";
import { withAccountApiKey, withStatsApiKey } from "@/utils/api-middleware";
import { withMailSplits } from "@/utils/mail-api/splits";
import { createOrgStatsRoute } from "@/app/api/organizations/[organizationId]/stats/utils";

// `@/env` reads process.env when it is first evaluated, so these must be set
// before any product module loads.
vi.hoisted(() => {
  process.env.ADMINS = "site-admin@example.com";
  process.env.API_KEY_SALT = "fake-test-salt";
  process.env.NEXT_PUBLIC_EXTERNAL_API_ENABLED = "true";
});

vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));
vi.mock("@/utils/prisma", () => ({ default: createFakePrisma() }));
vi.mock("@/utils/redis", () => ({
  redis: createEmptyRedis(),
  expire: async () => undefined,
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@sentry/nextjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/nextjs")>()),
  captureException: vi.fn(),
  setTag: vi.fn(),
  setUser: vi.fn(),
}));
vi.mock("@/utils/error", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/error")>()),
  captureException: vi.fn(),
}));

const BASE = "http://localhost:3000";
const MAILBOX_HEADER = "X-Email-Account-ID";
const KEY_HEADER = "API-Key";

const KEYS = {
  rulesOnly: "fake-key-rules-0001",
  statsOnly: "fake-key-stats-0002",
  inactive: "fake-key-inactive-0003",
  unknown: "fake-key-unknown-9999",
};

const fakeProvider = { name: "fake-provider" };

beforeEach(() => {
  vi.clearAllMocks();
  seedDatabase();
  vi.mocked(createEmailProvider).mockResolvedValue(fakeProvider as never);
  signInAs(null);
});

describe("withAuth", () => {
  it("refuses a request without a session", async () => {
    const handler = okHandler();
    const res = await withAuth("test", handler)(request("/api/user/me"), ctx());

    await expectRefusal(res, 401, "Unauthorized");
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets a signed-in user reach the handler", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withAuth("test", handler)(request("/api/user/me"), ctx());

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].auth.userId).toBe("user-alice");
  });
});

describe("withEmailAccount", () => {
  it("refuses a request without a session", async () => {
    const handler = okHandler();
    const res = await withEmailAccount("test", handler)(
      request("/api/user/x", { mailbox: "ea-alice" }),
      ctx(),
    );

    await expectRefusal(res, 401, "Unauthorized");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a signed-in user who sends no mailbox header", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withEmailAccount("test", handler)(
      request("/api/user/x"),
      ctx(),
    );

    await expectRefusal(res, 403, "Email account ID is required");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a user who names another person's mailbox", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withEmailAccount("test", handler)(
      request("/api/user/x", { mailbox: "ea-bob" }),
      ctx(),
    );

    await expectRefusal(res, 403, "Invalid account ID");
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets the owner of the mailbox reach the handler", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withEmailAccount("test", handler)(
      request("/api/user/x", { mailbox: "ea-alice" }),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].auth).toEqual({
      userId: "user-alice",
      emailAccountId: "ea-alice",
      email: "alice@example.com",
    });
  });
});

describe("withEmailAccount with allowOrgAdmins", () => {
  const route = (handler: ReturnType<typeof okHandler>) =>
    withEmailAccount("test", handler, { allowOrgAdmins: true });

  it("refuses a plain member of the same organisation, even when the target consented", async () => {
    signInAs("user-nora");
    const handler = okHandler();
    const res = await route(handler)(
      request("/api/user/x", { mailbox: "ea-mia" }),
      ctx(),
    );

    await expectRefusal(res, 403, "Insufficient permissions");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses an administrator of another organisation, even when the target consented", async () => {
    signInAs("user-ben");
    const handler = okHandler();
    const res = await route(handler)(
      request("/api/user/x", { mailbox: "ea-mia" }),
      ctx(),
    );

    await expectRefusal(res, 403, "Insufficient permissions");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses the organisation's admin when the target has not consented", async () => {
    signInAs("user-ann");
    const handler = okHandler();
    const res = await route(handler)(
      request("/api/user/x", { mailbox: "ea-nora" }),
      ctx(),
    );

    await expectRefusal(
      res,
      403,
      "Analytics access not permitted by this member",
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets the organisation's admin reach a consenting member's mailbox", async () => {
    signInAs("user-ann");
    const handler = okHandler();
    const res = await route(handler)(
      request("/api/user/x", { mailbox: "ea-mia" }),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].auth).toEqual({
      userId: "user-ann",
      emailAccountId: "ea-mia",
      email: "mia@example.com",
    });
  });
});

describe("withEmailProvider", () => {
  it("refuses a request without a session", async () => {
    const handler = okHandler();
    const res = await withEmailProvider("test", handler)(
      request("/api/user/x", { mailbox: "ea-alice" }),
      ctx(),
    );

    await expectRefusal(res, 401, "Unauthorized");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a signed-in user who sends no mailbox header", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withEmailProvider("test", handler)(
      request("/api/user/x"),
      ctx(),
    );

    await expectRefusal(res, 403, "Email account ID is required");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a user who names another person's mailbox", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withEmailProvider("test", handler)(
      request("/api/user/x", { mailbox: "ea-bob" }),
      ctx(),
    );

    await expectRefusal(res, 403, "Invalid account ID");
    expect(handler).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("lets the owner of the mailbox reach the handler with a provider", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withEmailProvider("test", handler)(
      request("/api/user/x", { mailbox: "ea-alice" }),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].emailProvider).toBe(fakeProvider);
    expect(createEmailProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "ea-alice",
        provider: "google",
      }),
    );
  });
});

describe("withAdmin", () => {
  it("refuses a request without a session", async () => {
    const handler = okHandler();
    const res = await withAdmin("test", handler)(
      request("/api/admin/x"),
      ctx(),
    );

    await expectRefusal(res, 401, "Unauthorized");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a signed-in user who is not a site administrator", async () => {
    signInAs("user-alice");
    const handler = okHandler();
    const res = await withAdmin("test", handler)(
      request("/api/admin/x"),
      ctx(),
    );

    await expectRefusal(res, 403, "Unauthorized");
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets a site administrator reach the handler", async () => {
    signInAs("user-site-admin");
    const handler = okHandler();
    const res = await withAdmin("test", handler)(
      request("/api/admin/x"),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });
});

describe("withMailSplits", () => {
  const ownPath = "/api/mail/accounts/ea-alice/splits";

  function splitsRoute() {
    const handler = vi.fn(
      async (_request: unknown, _params: unknown, _body: unknown) => ({
        splits: [],
      }),
    );
    return { handler, route: withMailSplits("test", handler) };
  }

  it("refuses a request without a session", async () => {
    const { handler, route } = splitsRoute();
    const res = await route(
      request(ownPath, { mailbox: "ea-alice" }),
      ctx({ accountId: "ea-alice" }),
    );

    await expectRefusal(res, 401, "Unauthorized");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a signed-in user who sends no mailbox header", async () => {
    signInAs("user-alice");
    const { handler, route } = splitsRoute();
    const res = await route(request(ownPath), ctx({ accountId: "ea-alice" }));

    await expectRefusal(res, 403, "Email account ID is required");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a user who names another person's mailbox in the header", async () => {
    signInAs("user-alice");
    const { handler, route } = splitsRoute();
    const res = await route(
      request("/api/mail/accounts/ea-bob/splits", { mailbox: "ea-bob" }),
      ctx({ accountId: "ea-bob" }),
    );

    await expectRefusal(res, 403, "Invalid account ID");
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses the owner's header when the path names another mailbox", async () => {
    signInAs("user-alice");
    const { handler, route } = splitsRoute();
    const res = await route(
      request("/api/mail/accounts/ea-bob/splits", { mailbox: "ea-alice" }),
      ctx({ accountId: "ea-bob" }),
    );

    await expectMailError(res, 403, "forbidden");
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    "POST",
    "PATCH",
  ])("refuses a %s whose body names another mailbox", async (method) => {
    signInAs("user-alice");
    const { handler, route } = splitsRoute();
    const res = await route(
      request(ownPath, {
        mailbox: "ea-alice",
        method,
        body: { split: { accountId: "ea-bob", name: "Fake split" } },
      }),
      ctx({ accountId: "ea-alice" }),
    );

    await expectMailError(res, 403, "forbidden");
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets the owner read their own splits", async () => {
    signInAs("user-alice");
    const { handler, route } = splitsRoute();
    const res = await route(
      request(ownPath, { mailbox: "ea-alice" }),
      ctx({ accountId: "ea-alice" }),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(await res.json()).toMatchObject({ splits: [] });
  });

  it("lets the owner POST a body naming their own mailbox", async () => {
    signInAs("user-alice");
    const { handler, route } = splitsRoute();
    const body = { split: { accountId: "ea-alice", name: "Fake split" } };
    const res = await route(
      request(ownPath, { mailbox: "ea-alice", method: "POST", body }),
      ctx({ accountId: "ea-alice" }),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][2]).toEqual(body);
  });
});

describe("createOrgStatsRoute", () => {
  const notAdminMessage =
    "You are not a member of this organization or you do not have admin permissions";

  function statsRoute() {
    const getData = vi.fn(async () => ({ total: 0 }));
    return { getData, route: createOrgStatsRoute("test", getData) };
  }

  it("refuses a request without a session", async () => {
    const { getData, route } = statsRoute();
    const res = await route(
      request("/api/organizations/org-a/stats/x"),
      ctx({ organizationId: "org-a" }),
    );

    await expectRefusal(res, 401, "Unauthorized");
    expect(getData).not.toHaveBeenCalled();
  });

  it("refuses a plain member of the organisation", async () => {
    signInAs("user-mia");
    const { getData, route } = statsRoute();
    const res = await route(
      request("/api/organizations/org-a/stats/x"),
      ctx({ organizationId: "org-a" }),
    );

    await expectRefusal(res, 400, notAdminMessage);
    expect(getData).not.toHaveBeenCalled();
  });

  it("refuses an administrator of another organisation", async () => {
    signInAs("user-ben");
    const { getData, route } = statsRoute();
    const res = await route(
      request("/api/organizations/org-a/stats/x"),
      ctx({ organizationId: "org-a" }),
    );

    await expectRefusal(res, 400, notAdminMessage);
    expect(getData).not.toHaveBeenCalled();
  });

  it("lets the organisation's admin reach the stats", async () => {
    signInAs("user-ann");
    const { getData, route } = statsRoute();
    const res = await route(
      request("/api/organizations/org-a/stats/x"),
      ctx({ organizationId: "org-a" }),
    );

    expect(res.status).toBe(200);
    expect(getData).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-a" }),
    );
    expect(await res.json()).toEqual({ total: 0 });
  });
});

describe("withAccountApiKey", () => {
  const route = (handler: ReturnType<typeof okHandler>) =>
    withAccountApiKey("test", ["RULES_READ"], handler);

  it.each([
    ["no key", undefined, 401, "Missing API key"],
    ["an unknown key", KEYS.unknown, 401, "Invalid API key"],
    ["an inactive key", KEYS.inactive, 401, "Invalid API key"],
    [
      "a key without the RULES_READ scope",
      KEYS.statsOnly,
      403,
      "API key does not have required permissions",
    ],
  ])("refuses a request with %s", async (_label, key, status, message) => {
    const handler = okHandler();
    const res = await route(handler)(
      request("/api/v1/rules", { apiKey: key }),
      ctx(),
    );

    await expectRefusal(res, status, message);
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets an active key with the scope reach the handler", async () => {
    const handler = okHandler();
    const res = await route(handler)(
      request("/api/v1/rules", { apiKey: KEYS.rulesOnly }),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].apiAuth).toMatchObject({
      apiKeyId: "key-rules",
      emailAccountId: "ea-alice",
      userId: "user-alice",
    });
  });
});

describe("withStatsApiKey", () => {
  it.each([
    ["no key", undefined, 401, "Missing API key"],
    ["an unknown key", KEYS.unknown, 401, "Invalid API key"],
    ["an inactive key", KEYS.inactive, 401, "Invalid API key"],
    [
      "a key without the STATS_READ scope",
      KEYS.rulesOnly,
      403,
      "API key does not have required permissions",
    ],
  ])("refuses a request with %s", async (_label, key, status, message) => {
    const handler = okHandler();
    const res = await withStatsApiKey("test", handler)(
      request("/api/v1/stats", { apiKey: key }),
      ctx(),
    );

    await expectRefusal(res, status, message);
    expect(handler).not.toHaveBeenCalled();
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("lets an active key with the scope reach the handler", async () => {
    const handler = okHandler();
    const res = await withStatsApiKey("test", handler)(
      request("/api/v1/stats", { apiKey: KEYS.statsOnly }),
      ctx(),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0].emailProvider).toBe(fakeProvider);
    expect(handler.mock.calls[0][0].apiAuth).toMatchObject({
      apiKeyId: "key-stats",
      emailAccountId: "ea-alice",
    });
  });
});

describe("fake database", () => {
  it("throws on a where operator it does not understand", async () => {
    const { default: prisma } = await import("@/utils/prisma");
    await expect(
      prisma.user.findFirst({ where: { email: { contains: "example" } } }),
    ).rejects.toThrow(/unsupported operator/);
  });
});

// ---------------------------------------------------------------------------
// Helpers

type AnyRequest = any;

function okHandler() {
  return vi.fn<(...args: AnyRequest[]) => Promise<Response>>(async () =>
    NextResponse.json({ ok: true }),
  ) as ReturnType<typeof vi.fn<(...args: AnyRequest[]) => Promise<Response>>> &
    NextHandler<AnyRequest>;
}

function signInAs(userId: string | null) {
  vi.mocked(auth).mockResolvedValue(
    (userId
      ? { user: { id: userId }, session: { id: `session-${userId}` } }
      : null) as never,
  );
}

function request(
  path: string,
  options: {
    mailbox?: string;
    apiKey?: string;
    method?: string;
    body?: unknown;
  } = {},
) {
  const headers = new Headers();
  if (options.mailbox) headers.set(MAILBOX_HEADER, options.mailbox);
  if (options.apiKey) headers.set(KEY_HEADER, options.apiKey);
  if (options.body !== undefined)
    headers.set("content-type", "application/json");
  return new NextRequest(new URL(path, BASE), {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function ctx(params: Record<string, string> = {}) {
  return { params: Promise.resolve(params) };
}

async function expectRefusal(res: Response, status: number, message: string) {
  const body = await res.json();
  expect({ status: res.status, message: errorMessageOf(body) }).toEqual({
    status,
    message,
  });
}

async function expectMailError(res: Response, status: number, code: string) {
  const body = await res.json();
  expect({ status: res.status, code: body?.error?.code }).toEqual({
    status,
    code,
  });
}

function errorMessageOf(body: { error?: unknown }) {
  if (typeof body?.error === "string") return body.error;
  return (body?.error as { message?: string } | undefined)?.message;
}

function createEmptyRedis() {
  return new Proxy(
    {},
    {
      get: (_target, method) =>
        method === "get" ? async () => null : async () => undefined,
    },
  );
}

type Row = Record<string, unknown>;
type Query = { where?: Row; data?: Row; select?: Row; include?: Row };
type Relation = {
  model: string;
  kind: "one" | "many";
  local: string;
  foreign: string;
};

const db: Record<string, Row[]> = {};

const RELATIONS: Record<string, Record<string, Relation>> = {
  user: {
    emailAccounts: {
      model: "emailAccount",
      kind: "many",
      local: "id",
      foreign: "userId",
    },
  },
  account: {
    user: { model: "user", kind: "one", local: "userId", foreign: "id" },
  },
  emailAccount: {
    user: { model: "user", kind: "one", local: "userId", foreign: "id" },
    account: {
      model: "account",
      kind: "one",
      local: "accountId",
      foreign: "id",
    },
    members: {
      model: "member",
      kind: "many",
      local: "id",
      foreign: "emailAccountId",
    },
  },
  organization: {
    members: {
      model: "member",
      kind: "many",
      local: "id",
      foreign: "organizationId",
    },
  },
  member: {
    organization: {
      model: "organization",
      kind: "one",
      local: "organizationId",
      foreign: "id",
    },
    emailAccount: {
      model: "emailAccount",
      kind: "one",
      local: "emailAccountId",
      foreign: "id",
    },
  },
  apiKey: {
    user: { model: "user", kind: "one", local: "userId", foreign: "id" },
    emailAccount: {
      model: "emailAccount",
      kind: "one",
      local: "emailAccountId",
      foreign: "id",
    },
  },
};

function seedDatabase() {
  const user = (id: string, email: string) => ({
    id,
    email,
    scimAccessDisabled: false,
  });
  const mailbox = (id: string, userId: string, email: string) => ({
    id,
    userId,
    email,
    accountId: `acc-${id}`,
  });
  const people: Array<[string, string, string]> = [
    ["user-alice", "ea-alice", "alice@example.com"],
    ["user-bob", "ea-bob", "bob@example.com"],
    ["user-ann", "ea-ann", "ann@example.com"],
    ["user-mia", "ea-mia", "mia@example.com"],
    ["user-nora", "ea-nora", "nora@example.com"],
    ["user-ben", "ea-ben", "ben@example.com"],
    ["user-max", "ea-max", "max@example.com"],
    ["user-site-admin", "ea-site-admin", "site-admin@example.com"],
  ];

  db.user = people.map(([userId, , email]) => user(userId, email));
  db.emailAccount = people.map(([userId, id, email]) =>
    mailbox(id, userId, email),
  );
  db.account = people.map(([userId, id]) => ({
    id: `acc-${id}`,
    userId,
    provider: "google",
    access_token: "fake-access-token",
    refresh_token: "fake-refresh-token",
    expires_at: null,
    scope: "fake-scope",
  }));
  db.organization = [
    { id: "org-a", name: "Org A" },
    { id: "org-b", name: "Org B" },
  ];
  // Each admin is listed before the plain members, so a filter that is
  // ignored finds the admin row and would wrongly let a member through.
  db.member = [
    member("m-ann", "org-a", "ea-ann", "admin", true),
    member("m-mia", "org-a", "ea-mia", "member", true),
    member("m-nora", "org-a", "ea-nora", "member", false),
    member("m-ben", "org-b", "ea-ben", "admin", true),
    member("m-max", "org-b", "ea-max", "member", true),
  ];
  db.apiKey = [
    apiKey("key-rules", KEYS.rulesOnly, true, ["RULES_READ"]),
    apiKey("key-stats", KEYS.statsOnly, true, ["STATS_READ"]),
    apiKey("key-inactive", KEYS.inactive, false, ["RULES_READ", "STATS_READ"]),
  ];
  db.signInLog = [];
}

function member(
  id: string,
  organizationId: string,
  emailAccountId: string,
  role: string,
  allowOrgAdminAnalytics: boolean,
) {
  return { id, organizationId, emailAccountId, role, allowOrgAdminAnalytics };
}

function apiKey(id: string, key: string, isActive: boolean, scopes: string[]) {
  return {
    id,
    userId: "user-alice",
    emailAccountId: "ea-alice",
    hashedKey: hashApiKey(key),
    isActive,
    expiresAt: null,
    lastUsedAt: null,
    scopes,
  };
}

function createFakePrisma() {
  return new Proxy(
    {},
    {
      get: (_target, model) => {
        if (typeof model !== "string") return;
        return fakeModel(model);
      },
    },
  ) as never;
}

function fakeModel(model: string) {
  const rows = () => {
    const table = db[model];
    if (!table) throw new Error(`fake prisma: unknown model "${model}"`);
    return table;
  };
  const find = (args: Query = {}) =>
    rows().filter((row) => matchesWhere(model, row, args.where ?? {}));

  return new Proxy(
    {
      findFirst: async (args: Query) => {
        const row = find(args)[0];
        return row ? project(model, row, args) : null;
      },
      findUnique: async (args: Query) => {
        const found = find(args);
        if (found.length > 1) {
          throw new Error(`fake prisma: ${model}.findUnique matched many rows`);
        }
        return found[0] ? project(model, found[0], args) : null;
      },
      findMany: async (args: Query = {}) =>
        find(args).map((row) => project(model, row, args)),
      update: async (args: Query) => {
        const row = find(args)[0];
        if (!row) throw new Error(`fake prisma: ${model}.update found no row`);
        Object.assign(row, args.data);
        return project(model, row, args);
      },
    },
    {
      get: (target, op) => {
        if (op in target) return target[op as keyof typeof target];
        if (op === "then") return;
        throw new Error(`fake prisma: ${model}.${String(op)} is not supported`);
      },
    },
  );
}

function matchesWhere(model: string, row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition === undefined) return true;
    if (key === "AND") {
      return toArray(condition).every((w) => matchesWhere(model, row, w));
    }
    if (key === "OR") {
      return (condition as Row[]).some((w) => matchesWhere(model, row, w));
    }
    if (key === "NOT") {
      return toArray(condition).every((w) => !matchesWhere(model, row, w));
    }

    const relation = RELATIONS[model]?.[key];
    if (relation) return matchesRelation(relation, row, condition);

    if (!(key in row)) {
      throw new Error(`fake prisma: unknown field "${model}.${key}"`);
    }
    return matchesScalar(row[key], condition);
  });
}

function matchesRelation(relation: Relation, row: Row, condition: unknown) {
  if (relation.kind === "many") {
    const related = relatedRows(relation, row);
    return Object.entries(condition as Row).every(([op, nested]) => {
      const test = (r: Row) => matchesWhere(relation.model, r, nested as Row);
      if (op === "some") return related.some(test);
      if (op === "every") return related.every(test);
      if (op === "none") return !related.some(test);
      throw new Error(`fake prisma: unsupported operator "${op}" on relation`);
    });
  }

  const target = relatedRows(relation, row)[0];
  if (condition === null) return !target;
  const c = condition as Row;
  if ("is" in c || "isNot" in c) {
    const keys = Object.keys(c).filter((k) => k !== "is" && k !== "isNot");
    if (keys.length) {
      throw new Error(`fake prisma: unsupported operator "${keys[0]}"`);
    }
    if ("is" in c && !matchesOne(relation.model, target, c.is)) return false;
    if ("isNot" in c && matchesOne(relation.model, target, c.isNot)) {
      return false;
    }
    return true;
  }
  return !!target && matchesWhere(relation.model, target, c);
}

function matchesOne(model: string, target: Row | undefined, where: unknown) {
  if (where === null) return !target;
  return !!target && matchesWhere(model, target, where as Row);
}

function matchesScalar(value: unknown, condition: unknown): boolean {
  if (
    condition === null ||
    typeof condition !== "object" ||
    condition instanceof Date
  ) {
    return isEqual(value, condition);
  }
  return Object.entries(condition as Row).every(([op, operand]) => {
    switch (op) {
      case "equals":
        return isEqual(value, operand);
      case "not":
        return !matchesScalar(value, operand);
      case "in":
        return (operand as unknown[]).some((o) => isEqual(value, o));
      case "notIn":
        return !(operand as unknown[]).some((o) => isEqual(value, o));
      case "has":
        return Array.isArray(value) && value.includes(operand);
      default:
        throw new Error(`fake prisma: unsupported operator "${op}"`);
    }
  });
}

function isEqual(a: unknown, b: unknown) {
  if (a instanceof Date && b instanceof Date)
    return a.getTime() === b.getTime();
  return a === b;
}

function relatedRows(relation: Relation, row: Row) {
  return (db[relation.model] ?? []).filter(
    (r) => r[relation.foreign] === row[relation.local],
  );
}

function project(model: string, row: Row, args: Query): Row {
  const shape = args.select ?? args.include;
  const result: Row = { ...row };
  if (!shape) return result;

  for (const [key, value] of Object.entries(shape)) {
    if (!value) continue;
    const relation = RELATIONS[model]?.[key];
    if (!relation) {
      if (!(key in row)) {
        throw new Error(`fake prisma: cannot select "${model}.${key}"`);
      }
      continue;
    }
    const nestedArgs = (value === true ? {} : value) as {
      where?: Row;
      select?: Row;
      include?: Row;
    };
    const related = relatedRows(relation, row);
    if (relation.kind === "many") {
      result[key] = related
        .filter((r) => matchesWhere(relation.model, r, nestedArgs.where ?? {}))
        .map((r) => project(relation.model, r, nestedArgs));
    } else {
      result[key] = related[0]
        ? project(relation.model, related[0], nestedArgs)
        : null;
    }
  }
  return result;
}

function toArray(value: unknown) {
  return (Array.isArray(value) ? value : [value]) as Row[];
}
