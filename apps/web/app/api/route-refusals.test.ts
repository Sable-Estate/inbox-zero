import { createHash, createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { enqueueBackgroundJob } from "@/utils/queue/dispatch";
import {
  methodKey,
  methodsUsing,
  type RouteMethod,
  SECRET_CHECKS,
  usesBinding,
  WEB_ROOT,
} from "@/__tests__/route-access-scan";

const state = vi.hoisted(() => ({
  settings: {} as Record<string, string | undefined>,
  request: null as Request | null,
  databaseCalls: 0,
  providerCalls: 0,
  /** Set once the method's access check lets the call through. */
  checkPassed: false,
  /** What the method did after its check passed. */
  afterCheck: [] as string[],
}));

// Settings: the real values, with the secrets under test replaced per case.
vi.mock("@/env", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(real.env, {
    get: (target, key) => {
      if (state.checkPassed && typeof key === "string")
        state.afterCheck.push(`setting ${key}`);
      return typeof key === "string" && key in state.settings
        ? state.settings[key]
        : Reflect.get(target, key);
    },
    has: (target, key) =>
      (typeof key === "string" && key in state.settings) ||
      Reflect.has(target, key),
  });
  return { ...real, env };
});
// The real checks, recording when one lets the call through.
vi.mock("@/utils/cron", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/utils/cron")>();
  return {
    ...real,
    hasCronSecret: recordPass(real.hasCronSecret),
    hasPostCronSecret: recordPass(real.hasPostCronSecret),
    isAuthorizedCronOrInternalRequest: recordPass(
      real.isAuthorizedCronOrInternalRequest,
    ),
  };
});
vi.mock("@/utils/internal-api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/utils/internal-api")>();
  return {
    ...real,
    isValidInternalApiKey: recordPass(real.isValidInternalApiKey),
  };
});
vi.mock("@/utils/qstash", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/utils/qstash")>();
  return {
    ...real,
    withQstashOrInternal: (
      handler: Parameters<typeof real.withQstashOrInternal>[0],
    ) =>
      real.withQstashOrInternal((request, context) => {
        state.checkPassed = true;
        return handler(request, context);
      }),
  };
});
// The real QStash check, not the stand-in from __tests__/setup.ts.
vi.mock("@upstash/qstash/nextjs", async () =>
  vi.importActual<typeof import("@upstash/qstash/nextjs")>(
    "@upstash/qstash/nextjs",
  ),
);
vi.mock("next/headers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/headers")>()),
  headers: async () => new Headers(state.request?.headers),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("@/utils/prisma", () => ({
  default: countingProxy(() => {
    state.databaseCalls++;
  }),
}));
vi.mock("@/utils/redis", () => ({
  redis: countingProxy(() => {
    state.databaseCalls++;
  }),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => {
    state.providerCalls++;
    throw new Error("mail provider faked in tests");
  }),
}));
vi.mock("@/utils/queue/dispatch", () => ({
  enqueueBackgroundJob: vi.fn(async () => undefined),
}));

const BASE = "http://localhost:3000";
const CRON = "made-up-cron-secret";
const INTERNAL = "made-up-internal-key";
const QSTASH_KEYS = {
  current: "made-up-qstash-current-key",
  next: "made-up-qstash-next-key",
};
const BODY = JSON.stringify({ madeUp: true });

/** Each method is tested by its strongest shared-secret check. */
const CHECK_ORDER = [
  "withQstashOrInternal",
  "isAuthorizedCronOrInternalRequest",
  "hasPostCronSecret",
  "hasCronSecret",
  "isValidInternalApiKey",
  "HEALTH_API_KEY",
] as const;
type CheckName = (typeof CHECK_ORDER)[number];

/** Methods whose refusals are proved in their own test file. */
const NAMED_TEST_FILES: Record<string, string> = {
  "GET app/api/health/route.ts": "app/api/health/route.test.ts",
};

/** The status each method refuses with, when it isn't 401. */
const REFUSAL_STATUS: Record<string, number> = {
  // Answers 200 `Invalid API key` by design.
  "POST app/api/user/categorize/senders/batch/simple/route.ts": 200,
};

/** Methods whose control needs other settings. */
const CONTROL_SETTINGS: Record<string, Record<string, string | undefined>> = {
  // With QSTASH_TOKEN set it answers 200 "disabled" before its check.
  "POST app/api/user/categorize/senders/batch/simple/route.ts": {
    QSTASH_TOKEN: undefined,
  },
};

// A route's first import loads its whole module graph, which on a busy
// machine takes longer than the default timeout.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 300_000 });

const secretMethods = methodsUsing(SECRET_CHECKS);
const routeModules = new Map<string, Record<string, unknown>>();

beforeAll(async () => {
  for (const file of new Set(secretMethods.map((method) => method.file)))
    routeModules.set(file, await import(path.join(WEB_ROOT, file)));
});

let networkCalls: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.clearAllMocks();
  state.settings = {
    CRON_SECRET: undefined,
    INTERNAL_API_KEY: undefined,
    QSTASH_TOKEN: undefined,
  };
  state.request = null;
  state.databaseCalls = 0;
  state.providerCalls = 0;
  state.checkPassed = false;
  state.afterCheck = [];
  networkCalls = [];
  // Read by provider libraries straight from the process, not from @/env.
  vi.stubEnv("CLOUD", "");
  for (const key of ["QSTASH_CURRENT_SIGNING_KEY", "QSTASH_NEXT_SIGNING_KEY"])
    savedEnv[key] = process.env[key];
  delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  delete process.env.QSTASH_NEXT_SIGNING_KEY;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    networkCalls.push(String(input instanceof Request ? input.url : input));
    throw new Error("network blocked in tests");
  });
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

type Settings = Record<string, string | undefined>;
type Case = {
  name: string;
  settings: Settings;
  build: (method: RouteMethod) => NextRequest;
  /** When the check itself answers, not the method. */
  status?: number;
};

const NO_VALUE = [
  ["nothing", undefined],
  ["an empty value", ""],
  ["Bearer undefined", "Bearer undefined"],
] as const;

function headerCases(
  secret: "CRON_SECRET" | "INTERNAL_API_KEY",
  other: Settings,
): { refusals: Case[]; controls: Case[] } {
  const send = (value: string | undefined) => (method: RouteMethod) =>
    request(method, { [headerFor(secret)]: valueFor(secret, value) }, BODY);
  const right = secret === "CRON_SECRET" ? CRON : INTERNAL;
  const otherLabel = describeSettings(other);
  const refusals: Case[] = [];
  for (const [setting, settingValue] of [
    ["unset", undefined],
    ["empty", ""],
  ] as const) {
    for (const [label, value] of NO_VALUE) {
      refusals.push({
        name: `${secret} ${setting}, ${otherLabel}, caller sends ${label}`,
        settings: { ...other, [secret]: settingValue },
        build: send(value),
      });
    }
  }
  refusals.push(
    {
      name: `${secret} set, ${otherLabel}, value missing`,
      settings: { ...other, [secret]: right },
      build: send(undefined),
    },
    {
      name: `${secret} set, ${otherLabel}, value wrong`,
      settings: { ...other, [secret]: right },
      build: send(`${right}-wrong`),
    },
  );
  return {
    refusals,
    controls: [
      {
        name: `${secret} set, ${otherLabel}, right value`,
        settings: { ...other, [secret]: right },
        build: send(right),
      },
    ],
  };
}

function bodyCases(): { refusals: Case[]; controls: Case[] } {
  const send = (body: object | undefined) => (method: RouteMethod) =>
    request(method, {}, body === undefined ? undefined : JSON.stringify(body));
  const refusals: Case[] = [];
  for (const [setting, settingValue] of [
    ["unset", undefined],
    ["empty", ""],
  ] as const) {
    refusals.push(
      {
        name: `CRON_SECRET ${setting}, caller sends nothing`,
        settings: { CRON_SECRET: settingValue },
        build: send(undefined),
      },
      {
        name: `CRON_SECRET ${setting}, caller sends an empty value`,
        settings: { CRON_SECRET: settingValue },
        build: send({ CRON_SECRET: "" }),
      },
      {
        name: `CRON_SECRET ${setting}, caller sends undefined`,
        settings: { CRON_SECRET: settingValue },
        build: send({ CRON_SECRET: "undefined" }),
      },
    );
  }
  refusals.push(
    {
      name: "CRON_SECRET set, value missing",
      settings: { CRON_SECRET: CRON },
      build: send({}),
    },
    {
      name: "CRON_SECRET set, value wrong",
      settings: { CRON_SECRET: CRON },
      build: send({ CRON_SECRET: `${CRON}-wrong` }),
    },
  );
  return {
    refusals,
    controls: [
      {
        name: "CRON_SECRET set, right value",
        settings: { CRON_SECRET: CRON },
        build: send({ CRON_SECRET: CRON }),
      },
    ],
  };
}

function cronOrInternalCases() {
  const parts = [
    headerCases("CRON_SECRET", { INTERNAL_API_KEY: undefined }),
    headerCases("CRON_SECRET", { INTERNAL_API_KEY: INTERNAL }),
    headerCases("INTERNAL_API_KEY", { CRON_SECRET: undefined }),
    headerCases("INTERNAL_API_KEY", { CRON_SECRET: CRON }),
  ];
  return {
    refusals: parts.flatMap((part) => part.refusals),
    controls: parts.flatMap((part) => part.controls),
  };
}

function qstashCases() {
  const withoutToken = headerCases("INTERNAL_API_KEY", {
    QSTASH_TOKEN: undefined,
  });
  const token = { QSTASH_TOKEN: "made-up-qstash-token" };
  const keys = {
    QSTASH_CURRENT_SIGNING_KEY: QSTASH_KEYS.current,
    QSTASH_NEXT_SIGNING_KEY: QSTASH_KEYS.next,
  };
  const signed =
    (options: Parameters<typeof qstashSignature>[0], body = BODY) =>
    (method: RouteMethod) =>
      request(method, { "upstash-signature": qstashSignature(options) }, body);

  const refusals: Case[] = [
    ...withoutToken.refusals,
    {
      name: "QSTASH_TOKEN set, no signature",
      settings: { ...token, ...keys, INTERNAL_API_KEY: INTERNAL },
      build: (method) => request(method, {}, BODY),
      status: 403,
    },
    {
      name: "QSTASH_TOKEN set, wrong internal key and no signature",
      settings: { ...token, ...keys, INTERNAL_API_KEY: INTERNAL },
      build: (method) =>
        request(method, { "x-api-key": `${INTERNAL}-wrong` }, BODY),
      status: 403,
    },
    {
      name: "QSTASH_TOKEN set, expired signature",
      settings: { ...token, ...keys },
      build: signed({ key: QSTASH_KEYS.current, expiresIn: -600 }),
      status: 500,
    },
    {
      name: "QSTASH_TOKEN set, signature from a wrong key",
      settings: { ...token, ...keys },
      build: signed({ key: "made-up-wrong-key" }),
      status: 500,
    },
    {
      name: "QSTASH_TOKEN set, body changed after signing",
      settings: { ...token, ...keys },
      build: signed(
        { key: QSTASH_KEYS.current },
        JSON.stringify({ madeUp: false }),
      ),
      status: 500,
    },
    {
      name: "QSTASH_TOKEN set, signing keys missing",
      settings: { ...token },
      build: signed({ key: QSTASH_KEYS.current }),
      status: 500,
    },
  ];
  const controls: Case[] = [
    ...withoutToken.controls,
    {
      name: "QSTASH_TOKEN set, correctly signed",
      settings: { ...token, ...keys },
      build: signed({ key: QSTASH_KEYS.current }),
    },
    {
      name: "QSTASH_TOKEN set, right internal key",
      settings: { ...token, ...keys, INTERNAL_API_KEY: INTERNAL },
      build: (method) => request(method, { "x-api-key": INTERNAL }, BODY),
    },
  ];
  return { refusals, controls };
}

const CASES: Partial<
  Record<CheckName, { refusals: Case[]; controls: Case[] }>
> = {
  hasCronSecret: headerCases("CRON_SECRET", {}),
  hasPostCronSecret: bodyCases(),
  isAuthorizedCronOrInternalRequest: cronOrInternalCases(),
  isValidInternalApiKey: headerCases("INTERNAL_API_KEY", {}),
  withQstashOrInternal: qstashCases(),
};

describe("shared-secret methods", () => {
  it("finds them through the scanner", () => {
    expect(secretMethods.length).toBeGreaterThan(40);
  });

  it.each(
    Object.entries(NAMED_TEST_FILES),
  )("%s is proved in %s", (key, file) => {
    expect(secretMethods.map(methodKey)).toContain(key);
    expect(existsSync(path.join(WEB_ROOT, file))).toBe(true);
  });
});

describe.each(
  secretMethods
    .filter((method) => !NAMED_TEST_FILES[methodKey(method)])
    .map((method) => [methodKey(method), method] as const),
)("%s", (key, method) => {
  const check = strongestCheck(method);
  const refusalStatus = REFUSAL_STATUS[key] ?? 401;
  const cases = CASES[check];

  it("has refusal cases for its check", () => {
    expect(cases).toBeDefined();
  });

  it.each(cases?.refusals ?? [])("refuses: $name", async ({
    settings,
    build,
    status,
  }) => {
    Object.assign(state.settings, settings);
    applyProcessSettings(settings);

    const response = await call(method, build(method));

    expect(response.status).toBe(status ?? refusalStatus);
    expectNoWork();
  });

  it.each(cases?.controls ?? [])("lets through: $name", async ({
    settings,
    build,
  }) => {
    Object.assign(state.settings, settings, CONTROL_SETTINGS[key]);
    applyProcessSettings(settings);

    const response = await call(method, build(method));

    const work = [
      ...state.afterCheck,
      ...(state.databaseCalls > 0 ? ["database"] : []),
      ...(state.providerCalls > 0 ? ["mail provider"] : []),
      ...networkCalls,
      ...(vi.mocked(enqueueBackgroundJob).mock.calls.length > 0
        ? ["queue"]
        : []),
    ];
    expect(state.checkPassed).toBe(true);
    expect(work.length).toBeGreaterThan(0);
    expect([401, 403]).not.toContain(response.status);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function strongestCheck(method: RouteMethod): CheckName {
  const found = CHECK_ORDER.find((name) =>
    usesBinding(method, SECRET_CHECKS[name]),
  );
  if (!found) throw new Error(`${methodKey(method)} uses no known check`);
  return found;
}

function request(
  method: RouteMethod,
  headers: Record<string, string | undefined>,
  body?: string,
) {
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers))
    if (value !== undefined) clean[name] = value;
  const hasBody = method.method !== "GET" && method.method !== "HEAD";
  const url = `${BASE}/${method.file.replace(/^app\//, "").replace(/\/route\.tsx?$/, "")}`;
  return new NextRequest(url, {
    method: method.method,
    headers: { "content-type": "application/json", ...clean },
    body: hasBody ? (body ?? null) : undefined,
  });
}

async function call(method: RouteMethod, req: NextRequest) {
  state.request = req;
  for (const reader of ["json", "text", "formData", "arrayBuffer"] as const) {
    const read = req[reader].bind(req) as () => Promise<unknown>;
    Object.defineProperty(req, reader, {
      value: () => {
        if (state.checkPassed) state.afterCheck.push(`body ${reader}`);
        return read();
      },
    });
  }
  const mod = routeModules.get(method.file);
  if (!mod) throw new Error(`${method.file} was not loaded`);
  const handler = mod[method.method] as (
    req: NextRequest,
    ctx: { params: Promise<Record<string, string>> },
  ) => Promise<Response>;
  return handler(req, { params: Promise.resolve({}) });
}

function expectNoWork() {
  expect(state.checkPassed).toBe(false);
  expect(state.databaseCalls).toBe(0);
  expect(state.providerCalls).toBe(0);
  expect(networkCalls).toEqual([]);
  expect(vi.mocked(enqueueBackgroundJob)).not.toHaveBeenCalled();
}

function headerFor(secret: "CRON_SECRET" | "INTERNAL_API_KEY") {
  return secret === "CRON_SECRET" ? "authorization" : "x-api-key";
}

function valueFor(
  secret: "CRON_SECRET" | "INTERNAL_API_KEY",
  value: string | undefined,
) {
  if (value === undefined || value === "" || value.startsWith("Bearer "))
    return value;
  return secret === "CRON_SECRET" ? `Bearer ${value}` : value;
}

function describeSettings(settings: Settings) {
  const entries = Object.entries(settings);
  if (entries.length === 0) return "no other secret";
  return entries
    .map(([key, value]) => `${key} ${value === undefined ? "unset" : "set"}`)
    .join(", ");
}

function applyProcessSettings(settings: Settings) {
  for (const key of ["QSTASH_CURRENT_SIGNING_KEY", "QSTASH_NEXT_SIGNING_KEY"]) {
    if (key in settings) {
      const value = settings[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function qstashSignature({
  key,
  expiresIn = 300,
  body = BODY,
}: {
  key: string;
  expiresIn?: number;
  body?: string;
}) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    iss: "Upstash",
    sub: `${BASE}/made-up`,
    iat: now - 60,
    nbf: now - 60,
    exp: now + expiresIn,
    jti: "made-up-jwt-id",
    body: createHash("sha256").update(body).digest("base64url"),
  });
  const signature = createHmac("sha256", key)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function recordPass<Args extends unknown[], Result>(
  check: (...args: Args) => Result,
) {
  return (...args: Args): Result => {
    const result = check(...args);
    const record = (passed: unknown) => {
      if (passed === true) state.checkPassed = true;
    };
    if (result instanceof Promise) result.then(record, () => undefined);
    else record(result);
    return result;
  };
}

function countingProxy(onCall: () => void): unknown {
  const handler: ProxyHandler<() => void> = {
    get: (_target, prop) => {
      if (prop === "then") return;
      return new Proxy(() => undefined, handler);
    },
    apply: () => {
      onCall();
      return Promise.resolve(null);
    },
  };
  return new Proxy(() => undefined, handler);
}
