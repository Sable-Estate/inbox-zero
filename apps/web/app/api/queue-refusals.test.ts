import path from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { forwardQueueMessageToInternalApi } from "@/utils/queue/forward-to-internal-api";
import { executeAutomationJobRun } from "@/utils/automation-jobs/execute";
import { processFollowUpRemindersForEmailAccountId } from "@/utils/follow-up/process";
import {
  HTTP_METHODS,
  methodKey,
  methodsUsing,
  QUEUE_CHECKS,
  type RouteMethod,
  WEB_ROOT,
} from "@/__tests__/route-access-scan";

// The queue client reads its deployment id when the route module loads.
vi.hoisted(() => {
  process.env.VERCEL_DEPLOYMENT_ID = "dpl_madeup0001";
});

// The work behind each queue check. Everything up to it is the real code.
vi.mock("@/utils/queue/forward-to-internal-api", () => ({
  forwardQueueMessageToInternalApi: vi.fn(async () => undefined),
}));
vi.mock("@/utils/automation-jobs/execute", async () => {
  const { z } = await import("zod");
  return {
    executeAutomationJobBody: z.object({
      automationJobRunId: z.string().min(1),
    }),
    executeAutomationJobRun: vi.fn(async () => new Response(null)),
  };
});
vi.mock("@/utils/follow-up/process", () => ({
  processFollowUpRemindersForEmailAccountId: vi.fn(async () => ({})),
}));
vi.mock("@/utils/prisma", () => ({ default: createCountingPrisma() }));
vi.mock("@/utils/redis", () => ({ redis: createCountingPrisma() }));

const QUEUE_HOST_SUFFIX = ".vercel-queue.com";
const MESSAGE_ID = "msg-made-up-0001";
const RECEIPT_HANDLE = "receipt-made-up-0001";

// One payload that every queue schema accepts; unknown keys are dropped.
const PAYLOAD = {
  emailAccountId: "account-made-up-1",
  automationJobRunId: "run-made-up-1",
  recordingId: "recording-made-up-1",
  meetingId: "meeting-made-up-1",
  jobId: "job-made-up-1",
  chunkToken: "chunk-made-up-1",
  invoiceId: "invoice-made-up-1",
  message: {
    id: "message-made-up-1",
    threadId: "thread-made-up-1",
    from: "sender@example.invalid",
    subject: "Made-up subject",
    content: "Made-up content",
  },
};

const WORK = [
  forwardQueueMessageToInternalApi,
  executeAutomationJobRun,
  processFollowUpRemindersForEmailAccountId,
];

type ServiceMode = "forged" | "accepted";
type ServiceCall = { method: string; url: string };

let serviceMode: ServiceMode = "forged";
let databaseCalls = 0;
let serviceCalls: ServiceCall[] = [];
let otherNetworkCalls: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
/** Read by the queue library straight from the process; fixed per case. */
const UNSET_PROCESS_SETTINGS = [
  "CLOUD",
  "VERCEL_CLI_VERSION",
  "VERCEL_DEPLOYMENT_ID",
  "VERCEL_QUEUE_BASE_URL",
  "VERCEL_QUEUE_DEBUG",
  "VERCEL_QUEUE_TOKEN",
  "VERCEL_QUEUE_TRACE_PROPAGATION",
  "VERCEL_REGION",
];

// A route's first import loads its whole module graph, which on a busy
// machine takes longer than the default timeout.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 300_000 });

const routeModules = new Map<string, Record<string, unknown>>();

beforeAll(async () => {
  for (const file of new Set(methodsUsing(QUEUE_CHECKS).map((m) => m.file)))
    routeModules.set(file, await import(path.join(WEB_ROOT, file)));
});

beforeEach(() => {
  vi.clearAllMocks();
  databaseCalls = 0;
  serviceCalls = [];
  otherNetworkCalls = [];
  for (const key of [
    "NODE_ENV",
    "VERCEL",
    "VERCEL_OIDC_TOKEN",
    ...UNSET_PROCESS_SETTINGS,
  ])
    savedEnv[key] = process.env[key];
  for (const key of UNSET_PROCESS_SETTINGS) setEnv(key, undefined);
  setEnv("NODE_ENV", "production");
  setEnv("VERCEL", undefined);
  // The library's own identity: a made-up, unsigned token that has not expired.
  setEnv("VERCEL_OIDC_TOKEN", madeUpOidcToken());
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) setEnv(key, value);
  vi.unstubAllGlobals();
});

type DeliveryForm = {
  name: string;
  asksTheService: boolean;
  build: () => Request;
};

const FORMS: DeliveryForm[] = [
  {
    name: "structured v1beta",
    asksTheService: true,
    build: () =>
      new Request("http://localhost:3000/queue", {
        method: "POST",
        headers: { "content-type": "application/cloudevents+json" },
        body: JSON.stringify({
          type: "com.vercel.queue.v1beta",
          source: "made-up",
          id: "event-made-up-1",
          data: {
            queueName: "made-up-topic",
            consumerGroup: "made-up-consumer",
            messageId: MESSAGE_ID,
          },
        }),
      }),
  },
  {
    name: "v2beta without a receipt handle",
    asksTheService: true,
    build: () =>
      new Request("http://localhost:3000/queue", {
        method: "POST",
        headers: v2Headers(),
      }),
  },
  {
    name: "v2beta with a receipt handle and body",
    asksTheService: false,
    build: () =>
      new Request("http://localhost:3000/queue", {
        method: "POST",
        headers: {
          ...v2Headers(),
          "ce-vqsreceipthandle": RECEIPT_HANDLE,
          "ce-vqsdeliverycount": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify(PAYLOAD),
      }),
  },
];

function v2Headers() {
  return {
    "ce-type": "com.vercel.queue.v2beta",
    "ce-vqsqueuename": "made-up-topic",
    "ce-vqsconsumergroup": "made-up-consumer",
    "ce-vqsmessageid": MESSAGE_ID,
  };
}

const queueMethods = methodsUsing(QUEUE_CHECKS);
const postMethods = queueMethods.filter((m) => m.method === "POST");
const otherMethods = queueMethods.filter((m) => m.method !== "POST");

describe("queue deliveries", () => {
  it("finds every method of each queue route through the scanner", () => {
    const files = new Set(queueMethods.map((m) => m.file));
    expect(files.size).toBeGreaterThanOrEqual(11);
    for (const file of files) {
      const methods = queueMethods.filter((m) => m.file === file);
      expect(methods.map((m) => m.method).sort()).toEqual(
        [...HTTP_METHODS].sort(),
      );
    }
  });

  describe.each(
    otherMethods.map((m) => [methodKey(m), m] as const),
  )("%s", (_key, method) => {
    const build = () =>
      new Request("http://localhost:3000/queue", {
        method: method.method,
        headers: v2Headers(),
      });

    it.each([
      "forged",
      "accepted",
    ] as const)("answers 404 away from the host whose queue delivers to it, calling nothing (%s)", async (mode) => {
      serviceMode = mode;

      const response = await callRoute(method, build());

      expect(response.status).toBe(404);
      expectNoWork();
      expect(serviceCalls).toEqual([]);
    });

    it("answers 405 on its own host, calling nothing", async () => {
      setEnv("VERCEL", "1");
      serviceMode = "accepted";

      const response = await callRoute(method, build());

      expect(response.status).toBe(405);
      expectNoWork();
      expect(serviceCalls).toEqual([]);
    });
  });

  describe.each(
    postMethods.map((m) => [methodKey(m), m] as const),
  )("%s", (_key, method) => {
    describe("away from the host whose queue delivers to it", () => {
      describe.each(FORMS)("$name", (form) => {
        it.each([
          "forged",
          "accepted",
        ] as const)("answers 404 to a delivery the service would call %s, calling nothing", async (mode) => {
          serviceMode = mode;

          const response = await callRoute(method, form.build());

          expect(response.status).toBe(404);
          expectNoWork();
          expect(serviceCalls).toEqual([]);
        });
      });
    });

    describe("on its own host", () => {
      beforeEach(() => {
        setEnv("VERCEL", "1");
      });

      describe.each(FORMS)("$name", (form) => {
        it("refuses a forged delivery", async () => {
          serviceMode = "forged";

          const response = await callRoute(method, form.build());

          expectNoWork();
          // The library runs a receipt-handle body without asking the
          // service, so that form is answered before the library is reached.
          if (!form.asksTheService) {
            expect(response.status).toBe(404);
            expect(serviceCalls).toEqual([]);
          }
        });

        if (form.asksTheService) {
          it("reaches the work for a delivery the service accepts", async () => {
            serviceMode = "accepted";

            await callRoute(method, form.build());

            expect(workCalls()).toBe(1);
            expect(otherNetworkCalls).toEqual([]);
          });
        } else {
          it("answers 404 even to a delivery the service would accept", async () => {
            serviceMode = "accepted";

            const response = await callRoute(method, form.build());

            expect(response.status).toBe(404);
            expectNoWork();
            expect(serviceCalls).toEqual([]);
          });
        }
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function callRoute(method: RouteMethod, request: Request) {
  const mod = routeModules.get(method.file);
  if (!mod) throw new Error(`${method.file} was not loaded`);
  const handler = mod[method.method] as (req: Request) => Promise<Response>;
  const response = await handler(request);
  await response.text();
  // Let the library settle its lease timers before the next case.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return response;
}

function expectNoWork() {
  expect(workCalls()).toBe(0);
  expect(countingCalls()).toBe(0);
  expect(otherNetworkCalls).toEqual([]);
}

function workCalls() {
  return WORK.reduce((sum, fn) => sum + vi.mocked(fn).mock.calls.length, 0);
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  const method = (init?.method ?? "GET").toUpperCase();
  if (!url.hostname.endsWith(QUEUE_HOST_SUFFIX)) {
    otherNetworkCalls.push(`${method} ${url.href}`);
    throw new Error("network blocked in tests");
  }
  serviceCalls.push({ method, url: url.pathname });

  const isReceiveById = method === "POST" && url.pathname.includes("/id/");
  const isLease = url.pathname.includes("/lease/");

  if (serviceMode === "forged") {
    // As the service answers a delivery it never sent: the message id is
    // unknown, and a receipt handle it never issued is not in a valid state.
    if (isReceiveById) return new Response("not found", { status: 404 });
    if (isLease) return new Response("invalid receipt handle", { status: 409 });
    return new Response("not found", { status: 404 });
  }

  if (isReceiveById) return multipartMessage();
  return new Response(null, { status: 204 });
}

function multipartMessage() {
  const boundary = "made-up-boundary";
  const body = [
    `--${boundary}`,
    `Vqs-Message-Id: ${MESSAGE_ID}`,
    "Vqs-Delivery-Count: 1",
    `Vqs-Timestamp: ${new Date().toISOString()}`,
    `Vqs-Receipt-Handle: ${RECEIPT_HANDLE}`,
    "Content-Type: application/json",
    "",
    JSON.stringify(PAYLOAD),
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
  });
}

function madeUpOidcToken() {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none", typ: "JWT" }),
    encode({ sub: "made-up", exp: Math.floor(Date.now() / 1000) + 3600 }),
    "made-up-signature",
  ].join(".");
}

function setEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function countingCalls() {
  return databaseCalls;
}

function createCountingPrisma(): unknown {
  const handler: ProxyHandler<() => void> = {
    get: (_target, prop) => {
      if (prop === "then") return;
      return new Proxy(() => undefined, handler);
    },
    apply: () => {
      databaseCalls++;
      return Promise.resolve(null);
    },
  };
  return new Proxy(() => undefined, handler);
}
