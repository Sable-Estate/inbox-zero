import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import https from "node:https";
import path from "node:path";
import { PassThrough } from "node:stream";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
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
import { buildSignedAssetProxyUrl } from "@inboxzero/image-proxy/proxy-url";
import { syncAppleSubscriptionToDb } from "@/ee/billing/apple";
import { signLocalAppleNotification } from "@/ee/billing/apple/local-testing";
import {
  methodKey,
  methodsUsing,
  type RouteMethod,
  SIGNATURE_CHECKS,
  WEB_ROOT,
} from "@/__tests__/route-access-scan";

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  request: null as Request | null,
  database: [] as { path: string; args: unknown[] }[],
  databaseResults: {} as Record<string, unknown>,
  network: [] as string[],
  keyList: null as unknown,
}));

// Settings: the real values, with the provider settings replaced per case.
vi.mock("@/env", async (importOriginal) => {
  const real = (await importOriginal()) as { env: object };
  const env = new Proxy(real.env, {
    get: (target, key) =>
      typeof key === "string" && key in state.settings
        ? state.settings[key]
        : Reflect.get(target, key),
    has: (target, key) =>
      (typeof key === "string" && key in state.settings) ||
      Reflect.has(target, key),
  });
  return { ...real, env };
});
vi.mock("next/headers", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  headers: async () => new Headers(state.request?.headers),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("@/utils/prisma", () => ({ default: recordingProxy("prisma") }));
vi.mock("@/utils/redis", () => ({
  redis: recordingProxy("redis"),
  expire: async () => undefined,
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => {
    state.database.push({ path: "mail-provider", args: [] });
    throw new Error("mail provider faked in tests");
  }),
}));
// The work behind each check, and a spy on Apple's verifier.
const work = vi.hoisted(() => ({
  processEvent: vi.fn(async () => undefined),
  getWebhookEmailAccount: vi.fn(async () => null),
  issueSentMessageOpenAddress: vi.fn(
    async () => "https://pixel.example.invalid/t/made-up",
  ),
  createSafeImageProxyFetch: vi.fn(
    async () =>
      new Response(new Uint8Array([71, 73, 70]), {
        headers: { "content-type": "image/gif" },
      }),
  ),
  verifyAppleNotificationPayload: vi.fn(),
}));
vi.mock("@/app/api/stripe/webhook/controller", () => ({
  processEvent: work.processEvent,
}));
vi.mock("@/utils/webhook/validate-webhook-account", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getWebhookEmailAccount: work.getWebhookEmailAccount,
}));
vi.mock(
  "@/utils/email/sent-message-open/sent-message-open-address.server",
  () => ({ issueSentMessageOpenAddress: work.issueSentMessageOpenAddress }),
);
vi.mock("@inboxzero/image-proxy/node-safe-fetch", () => ({
  createSafeImageProxyFetch: work.createSafeImageProxyFetch,
}));
vi.mock("@/ee/billing/apple", async (importOriginal) => {
  const real = (await importOriginal()) as {
    verifyAppleNotificationPayload: (payload: string) => Promise<unknown>;
  };
  work.verifyAppleNotificationPayload.mockImplementation(
    real.verifyAppleNotificationPayload,
  );
  return {
    ...real,
    verifyAppleNotificationPayload: work.verifyAppleNotificationPayload,
    syncAppleSubscriptionToDb: vi.fn(async () => undefined),
  };
});

const BASE = "http://localhost:3000";
const MICROSOFT_KEYS_URL =
  "https://login.microsoftonline.com/common/discovery/v2.0/keys";
/** Where the Teams library's key client fetches the Bot Framework keys. */
const BOT_FRAMEWORK_KEYS = {
  hostname: "login.botframework.com",
  path: "/v1/.well-known/keys",
};

const TELEGRAM_IDENTITY = {
  getMe: {
    id: 123_456,
    is_bot: true,
    first_name: "Made up",
    username: "madeup_bot",
  },
  getWebhookInfo: {
    url: "https://app.example.invalid/api/telegram/events",
    pending_update_count: 0,
  },
};
const TELEGRAM_IDENTITY_CALLS = Object.keys(
  TELEGRAM_IDENTITY,
) as (keyof typeof TELEGRAM_IDENTITY)[];

const SECRETS = {
  stripe: "whsec_made-up-stripe-secret",
  lemon: "made-up-lemon-secret",
  google: "made-up-google-token",
  outlook: "made-up-outlook-client-state",
  slack: "made-up-slack-signing-secret",
  chatReadSlack: "made-up-chat-read-slack-secret",
  chatReadTeams: "made-up-chat-read-teams-secret",
  telegram: "made-up-telegram-secret",
  standard: `whsec_${Buffer.from("made-up-standard-webhook-key").toString("base64")}`,
  imageProxy: "made-up-image-proxy-secret",
  addInClientId: "00000000-0000-4000-8000-000000000001",
};

const WORK = [
  work.processEvent,
  work.getWebhookEmailAccount,
  work.issueSentMessageOpenAddress,
  work.createSafeImageProxyFetch,
];

// A route's first import loads its whole module graph, which on a busy
// machine takes longer than the default timeout.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 300_000 });

const signatureMethods = methodsUsing(SIGNATURE_CHECKS);
const routeModules = new Map<string, Record<string, unknown>>();

let addInKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let otherKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let teamsKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let teamsKeyList: unknown;

beforeAll(async () => {
  for (const file of new Set(signatureMethods.map((method) => method.file)))
    routeModules.set(file, await import(path.join(WEB_ROOT, file)));
  addInKeys = await generateKeyPair("RS256");
  otherKeys = await generateKeyPair("RS256");
  teamsKeys = await generateKeyPair("RS256");
  teamsKeyList = {
    keys: [
      {
        ...(await exportJWK(teamsKeys.publicKey)),
        kid: "made-up-teams-key",
        alg: "RS256",
        use: "sig",
      },
    ],
  };
  state.keyList = {
    keys: [
      {
        ...(await exportJWK(addInKeys.publicKey)),
        kid: "made-up-key",
        alg: "RS256",
        use: "sig",
      },
    ],
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  state.settings = {};
  state.request = null;
  state.database = [];
  state.databaseResults = {};
  state.network = [];
  resetMessagingBot();
  // Read by the Teams library straight from the process, not from @/env.
  vi.stubEnv("CLOUD", "");
  // The Teams library fetches its key list over node's own HTTPS client.
  vi.spyOn(https, "request").mockImplementation(fakeHttpsRequest);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    // The faked provider key list and the bot library's own identity calls.
    if (url === MICROSOFT_KEYS_URL) return Response.json(state.keyList);
    const identity = TELEGRAM_IDENTITY_CALLS.find((name) =>
      url.endsWith(`/${name}`),
    );
    if (url.startsWith("https://api.telegram.org/") && identity)
      return Response.json({ ok: true, result: TELEGRAM_IDENTITY[identity] });
    state.network.push(url);
    throw new Error("network blocked in tests");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetMessagingBot();
});

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

type Settings = Record<string, unknown>;
type Refusal = {
  name: string;
  settings: Settings;
  build: () => Promise<NextRequest> | NextRequest;
  status: number;
  /** Extra checks on the answer or on what ran. */
  expect?: (response: Response) => Promise<void> | void;
};
type Control = {
  name: string;
  settings: Settings;
  build: () => Promise<NextRequest> | NextRequest;
  /** The first call after the check, or the answer, that proves it passed. */
  expect: (response: Response) => Promise<void> | void;
};
type ProviderCases = { refusals: Refusal[]; controls: Control[] };

const STRIPE_SETTINGS = {
  STRIPE_SECRET_KEY: "sk_test_made-up",
  STRIPE_WEBHOOK_SECRET: SECRETS.stripe,
};
const stripeEvent = JSON.stringify({
  id: "evt_made_up",
  object: "event",
  type: "invoice.payment_succeeded",
  data: { object: { id: "in_made_up", object: "invoice" } },
});

const SLACK_EVENT = JSON.stringify({
  type: "url_verification",
  challenge: "made-up-challenge",
});
const SLACK_COMMAND = new URLSearchParams({
  command: "/help",
  user_id: "U0MADEUP",
  team_id: "T0MADEUP",
  response_url: "https://hooks.example.invalid/made-up",
}).toString();

const CHAT_READ_SLACK_SETTINGS = {
  NEXT_PUBLIC_CHAT_READ_ENABLED: true,
  CHAT_READ_SLACK_CLIENT_ID: "made-up-client",
  CHAT_READ_SLACK_CLIENT_SECRET: "made-up-client-secret",
  CHAT_READ_SLACK_SIGNING_SECRET: SECRETS.chatReadSlack,
};
const CHAT_READ_TEAMS_SETTINGS = {
  NEXT_PUBLIC_CHAT_READ_ENABLED: true,
  CHAT_READ_TEAMS_CLIENT_ID: "made-up-client",
  CHAT_READ_TEAMS_CLIENT_SECRET: "made-up-client-secret",
  CHAT_READ_TEAMS_NOTIFICATION_SECRET: SECRETS.chatReadTeams,
};
const TEAMS_BOT_SETTINGS = {
  TEAMS_BOT_APP_ID: "00000000-0000-4000-8000-000000000002",
  TEAMS_BOT_APP_PASSWORD: "made-up-teams-password",
  TEAMS_BOT_APP_TENANT_ID: "00000000-0000-4000-8000-000000000003",
  SLACK_SIGNING_SECRET: undefined,
  TELEGRAM_BOT_TOKEN: undefined,
};
const TELEGRAM_SETTINGS = {
  TELEGRAM_BOT_TOKEN: "123456:made-up-bot-token",
  TELEGRAM_BOT_SECRET_TOKEN: SECRETS.telegram,
  SLACK_SIGNING_SECRET: undefined,
  TEAMS_BOT_APP_ID: undefined,
};
const APPLE_LOCAL_SETTINGS = {
  NODE_ENV: "test",
  APPLE_IAP_LOCAL_TESTING: true,
  APPLE_IAP_BUNDLE_ID: "com.example.madeup",
  APPLE_IAP_APPLE_ID: 1_234_567_890,
};
const ADD_IN_SETTINGS = {
  MICROSOFT_ADDIN_CLIENT_ID: SECRETS.addInClientId,
  MICROSOFT_TENANT_ID: "common",
};
const ADD_IN_TENANT = "00000000-0000-4000-8000-0000000000aa";

const CASES: Record<string, ProviderCases> = {
  "POST app/api/stripe/webhook/route.ts": {
    refusals: [
      {
        name: "setting unset",
        settings: { ...STRIPE_SETTINGS, STRIPE_WEBHOOK_SECRET: undefined },
        build: () => stripeRequest(stripeEvent),
        status: 500,
      },
      {
        name: "signature missing",
        settings: STRIPE_SETTINGS,
        build: () => post("stripe/webhook", stripeEvent),
        status: 400,
      },
      {
        name: "signature wrong",
        settings: STRIPE_SETTINGS,
        build: () => stripeRequest(stripeEvent, { secret: "whsec_wrong" }),
        status: 500,
      },
      {
        name: "body changed after signing",
        settings: STRIPE_SETTINGS,
        build: () =>
          stripeRequest(stripeEvent, {
            body: stripeEvent.replace("in_made_up", "in_changed"),
          }),
        status: 500,
      },
      {
        name: "signature too old",
        settings: STRIPE_SETTINGS,
        build: () =>
          stripeRequest(stripeEvent, {
            timestamp: Math.floor(Date.now() / 1000) - 3600,
          }),
        status: 500,
      },
    ],
    controls: [
      {
        name: "right signature reaches the event handler",
        settings: STRIPE_SETTINGS,
        build: () => stripeRequest(stripeEvent),
        expect: () => expect(work.processEvent).toHaveBeenCalledOnce(),
      },
    ],
  },

  "POST app/api/lemon-squeezy/webhook/route.ts": {
    refusals: [
      {
        name: "setting unset",
        settings: { LEMON_SQUEEZY_SIGNING_SECRET: undefined },
        build: () => lemonRequest(lemonBody()),
        status: 500,
      },
      {
        name: "signature missing",
        settings: { LEMON_SQUEEZY_SIGNING_SECRET: SECRETS.lemon },
        build: () => post("lemon-squeezy/webhook", lemonBody()),
        status: 500,
      },
      {
        name: "signature wrong",
        settings: { LEMON_SQUEEZY_SIGNING_SECRET: SECRETS.lemon },
        build: () => lemonRequest(lemonBody(), { secret: "wrong" }),
        status: 500,
      },
      {
        name: "body changed after signing",
        settings: { LEMON_SQUEEZY_SIGNING_SECRET: SECRETS.lemon },
        build: () =>
          lemonRequest(lemonBody(), { body: lemonBody("changed-customer") }),
        status: 500,
      },
    ],
    controls: [
      {
        name: "right signature reaches the subscription lookup",
        settings: { LEMON_SQUEEZY_SIGNING_SECRET: SECRETS.lemon },
        build: () => lemonRequest(lemonBody()),
        expect: () =>
          expect(databasePaths()).toContain("prisma.premium.findFirst"),
      },
    ],
  },

  "POST app/api/apple/webhook/route.ts": {
    // Apple's root certificates are fixed in the code, so the control signs
    // with the throwaway local-testing key, which only a non-production
    // process with APPLE_IAP_LOCAL_TESTING on accepts.
    refusals: [
      {
        name: "locally signed payload in production",
        settings: {
          ...APPLE_LOCAL_SETTINGS,
          NODE_ENV: "production",
        },
        build: async () =>
          post(
            "apple/webhook",
            JSON.stringify({ signedPayload: await localAppleNotification() }),
          ),
        status: 400,
      },
      {
        name: "signed payload not from Apple",
        settings: {
          APPLE_IAP_BUNDLE_ID: "com.example.madeup",
          APPLE_IAP_APPLE_ID: 1_234_567_890,
          APPLE_IAP_LOCAL_TESTING: undefined,
        },
        build: () =>
          post(
            "apple/webhook",
            JSON.stringify({ signedPayload: unsignedJwt({ madeUp: true }) }),
          ),
        status: 400,
        expect: async (response) => {
          expect(await response.json()).toEqual({
            error: "Invalid signed payload",
          });
          expect(work.verifyAppleNotificationPayload).toHaveBeenCalledOnce();
        },
      },
      {
        name: "malformed body",
        settings: { APPLE_IAP_BUNDLE_ID: "com.example.madeup" },
        build: () => post("apple/webhook", "{not json"),
        status: 400,
      },
    ],
    controls: [
      {
        name: "locally signed payload reaches the subscription sync",
        settings: APPLE_LOCAL_SETTINGS,
        build: async () =>
          post(
            "apple/webhook",
            JSON.stringify({ signedPayload: await localAppleNotification() }),
          ),
        expect: async (response) => {
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ received: true });
          expect(vi.mocked(syncAppleSubscriptionToDb)).toHaveBeenCalledWith(
            expect.objectContaining({
              originalTransactionId: "made-up-original-transaction",
              transactionId: "made-up-transaction",
            }),
          );
        },
      },
    ],
  },

  "POST app/api/google/webhook/route.ts": {
    refusals: [
      {
        name: "setting unset",
        settings: { GOOGLE_PUBSUB_VERIFICATION_TOKEN: undefined },
        build: () => post("google/webhook", googleBody()),
        status: 503,
      },
      {
        name: "token missing",
        settings: { GOOGLE_PUBSUB_VERIFICATION_TOKEN: SECRETS.google },
        build: () => post("google/webhook", googleBody()),
        status: 403,
      },
      {
        name: "token wrong",
        settings: { GOOGLE_PUBSUB_VERIFICATION_TOKEN: SECRETS.google },
        build: () => post("google/webhook?token=wrong", googleBody()),
        status: 403,
      },
    ],
    controls: [
      {
        name: "right token reaches the mailbox lookup",
        settings: { GOOGLE_PUBSUB_VERIFICATION_TOKEN: SECRETS.google },
        build: () =>
          post(`google/webhook?token=${SECRETS.google}`, googleBody()),
        expect: () =>
          expect(work.getWebhookEmailAccount).toHaveBeenCalledOnce(),
      },
      {
        // By design: an empty setting leaves the check to an upstream gateway.
        name: "empty setting lets the call through",
        settings: { GOOGLE_PUBSUB_VERIFICATION_TOKEN: "" },
        build: () => post("google/webhook", googleBody()),
        expect: () =>
          expect(work.getWebhookEmailAccount).toHaveBeenCalledOnce(),
      },
    ],
  },

  "POST app/api/outlook/webhook/route.ts": {
    refusals: [
      {
        name: "setting unset",
        settings: { MICROSOFT_WEBHOOK_CLIENT_STATE: undefined },
        build: () => post("outlook/webhook", outlookBody([SECRETS.outlook])),
        status: 500,
      },
      {
        name: "clientState missing",
        settings: { MICROSOFT_WEBHOOK_CLIENT_STATE: SECRETS.outlook },
        build: () => post("outlook/webhook", outlookBody([undefined])),
        status: 403,
      },
      {
        name: "clientState wrong",
        settings: { MICROSOFT_WEBHOOK_CLIENT_STATE: SECRETS.outlook },
        build: () => post("outlook/webhook", outlookBody(["wrong"])),
        status: 403,
      },
      {
        name: "one wrong clientState in a batch of two refuses the batch",
        settings: { MICROSOFT_WEBHOOK_CLIENT_STATE: SECRETS.outlook },
        build: () =>
          post("outlook/webhook", outlookBody([SECRETS.outlook, "wrong"])),
        status: 403,
      },
      {
        // By design: the subscription handshake repeats the token and reads nothing.
        name: "validation handshake",
        settings: { MICROSOFT_WEBHOOK_CLIENT_STATE: SECRETS.outlook },
        build: () => post("outlook/webhook?validationToken=made-up-token", ""),
        status: 200,
        expect: async (response) =>
          expect(await response.text()).toBe("made-up-token"),
      },
    ],
    controls: [
      {
        name: "right clientState reaches the notification store",
        settings: { MICROSOFT_WEBHOOK_CLIENT_STATE: SECRETS.outlook },
        build: () => post("outlook/webhook", outlookBody([SECRETS.outlook])),
        expect: () => expect(state.database.length).toBeGreaterThan(0),
      },
    ],
  },

  "POST app/api/slack/events/route.ts": slackCases({
    route: "slack/events",
    settings: { SLACK_SIGNING_SECRET: SECRETS.slack },
    unset: { SLACK_SIGNING_SECRET: undefined },
    secret: SECRETS.slack,
    body: SLACK_EVENT,
    contentType: "application/json",
    control: async (response) => {
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("made-up-challenge");
    },
  }),

  "POST app/api/slack/commands/route.ts": slackCases({
    route: "slack/commands",
    settings: { SLACK_SIGNING_SECRET: SECRETS.slack },
    unset: { SLACK_SIGNING_SECRET: undefined },
    secret: SECRETS.slack,
    body: SLACK_COMMAND,
    contentType: "application/x-www-form-urlencoded",
    control: async (response) => {
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveProperty("response_type");
    },
  }),

  "POST app/api/chat-read/slack/events/route.ts": slackCases({
    route: "chat-read/slack/events",
    settings: CHAT_READ_SLACK_SETTINGS,
    unset: {
      ...CHAT_READ_SLACK_SETTINGS,
      CHAT_READ_SLACK_SIGNING_SECRET: undefined,
    },
    secret: SECRETS.chatReadSlack,
    body: SLACK_EVENT,
    contentType: "application/json",
    control: async (response) => {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        challenge: "made-up-challenge",
      });
    },
  }),

  "POST app/api/chat-read/teams/notifications/route.ts": {
    refusals: [
      {
        name: "setting unset",
        settings: {
          ...CHAT_READ_TEAMS_SETTINGS,
          CHAT_READ_TEAMS_NOTIFICATION_SECRET: undefined,
        },
        build: () =>
          post(
            "chat-read/teams/notifications",
            teamsChatBody([SECRETS.chatReadTeams]),
          ),
        status: 503,
      },
      {
        name: "handshake without clientState",
        settings: CHAT_READ_TEAMS_SETTINGS,
        build: () =>
          post(
            "chat-read/teams/notifications",
            JSON.stringify({ validationToken: "made-up-token" }),
          ),
        status: 404,
      },
      {
        name: "handshake with a wrong clientState",
        settings: CHAT_READ_TEAMS_SETTINGS,
        build: () =>
          post(
            "chat-read/teams/notifications?clientState=wrong",
            JSON.stringify({ validationToken: "made-up-token" }),
          ),
        status: 404,
      },
      {
        // By design: an item with a wrong clientState is skipped, not refused.
        name: "notification with clientState missing",
        settings: CHAT_READ_TEAMS_SETTINGS,
        build: () =>
          post("chat-read/teams/notifications", teamsChatBody([undefined])),
        status: 202,
        expect: async (response) =>
          expect(await response.json()).toEqual({ ok: true, stored: 0 }),
      },
      {
        name: "notification with a wrong clientState",
        settings: CHAT_READ_TEAMS_SETTINGS,
        build: () =>
          post("chat-read/teams/notifications", teamsChatBody(["wrong"])),
        status: 202,
        expect: async (response) =>
          expect(await response.json()).toEqual({ ok: true, stored: 0 }),
      },
    ],
    controls: [
      {
        name: "handshake with the right clientState repeats the token",
        settings: CHAT_READ_TEAMS_SETTINGS,
        build: () =>
          post(
            `chat-read/teams/notifications?clientState=${SECRETS.chatReadTeams}`,
            JSON.stringify({ validationToken: "made-up-token" }),
          ),
        expect: async (response) => {
          expect(response.status).toBe(202);
          expect(await response.text()).toBe("made-up-token");
        },
      },
      {
        name: "in a mixed batch only the right item is handled",
        settings: CHAT_READ_TEAMS_SETTINGS,
        build: () =>
          post(
            "chat-read/teams/notifications",
            teamsChatBody([SECRETS.chatReadTeams, "wrong"]),
          ),
        expect: async (response) => {
          expect(response.status).toBe(202);
          const lookups = state.database.filter(
            (call) => call.path === "prisma.chatReadConnection.findMany",
          );
          expect(lookups).toHaveLength(1);
          expect(JSON.stringify(lookups[0].args)).toContain("sub-made-up-0");
          expect(JSON.stringify(state.database)).not.toContain("sub-made-up-1");
        },
      },
    ],
  },

  "POST app/api/teams/events/route.ts": {
    refusals: [
      {
        name: "setting unset",
        settings: { ...TEAMS_BOT_SETTINGS, TEAMS_BOT_APP_PASSWORD: undefined },
        build: () => post("teams/events", teamsActivity()),
        status: 503,
      },
      {
        name: "token missing",
        settings: TEAMS_BOT_SETTINGS,
        build: () => post("teams/events", teamsActivity()),
        status: 401,
        expect: async (response) =>
          expect(await response.json()).toHaveProperty("error"),
      },
      {
        name: "token malformed",
        settings: TEAMS_BOT_SETTINGS,
        build: () =>
          post("teams/events", teamsActivity(), {
            authorization: "Bearer not-a-token",
          }),
        status: 401,
        expect: async (response) =>
          expect(await response.json()).toHaveProperty("error"),
      },
      {
        name: "token signed by a key that is not listed",
        settings: TEAMS_BOT_SETTINGS,
        build: async () =>
          post("teams/events", teamsActivity(), {
            authorization: `Bearer ${await teamsToken({ key: otherKeys.privateKey })}`,
          }),
        status: 401,
      },
      {
        name: "token for another bot",
        settings: TEAMS_BOT_SETTINGS,
        build: async () =>
          post("teams/events", teamsActivity(), {
            authorization: `Bearer ${await teamsToken({ audience: "00000000-0000-4000-8000-0000000000bb" })}`,
          }),
        status: 401,
      },
    ],
    controls: [
      {
        name: "token signed by a listed key reaches the bot",
        settings: TEAMS_BOT_SETTINGS,
        build: async () =>
          post("teams/events", teamsActivity(), {
            authorization: `Bearer ${await teamsToken()}`,
          }),
        expect: (response) => {
          expect(response.status).toBe(200);
          expect(databasePaths()).toContain("prisma.messagingChannel.findMany");
        },
      },
    ],
  },

  "POST app/api/telegram/events/route.ts": {
    refusals: [
      {
        name: "setting unset (no bot token)",
        settings: { ...TELEGRAM_SETTINGS, TELEGRAM_BOT_TOKEN: undefined },
        build: () => post("telegram/events", telegramUpdate()),
        status: 503,
      },
      {
        name: "secret token missing",
        settings: TELEGRAM_SETTINGS,
        build: () => post("telegram/events", telegramUpdate()),
        status: 401,
      },
      {
        name: "secret token wrong",
        settings: TELEGRAM_SETTINGS,
        build: () =>
          post("telegram/events", telegramUpdate(), {
            "x-telegram-bot-api-secret-token": "wrong",
          }),
        status: 401,
      },
    ],
    controls: [
      {
        name: "right secret token is accepted",
        settings: TELEGRAM_SETTINGS,
        build: () =>
          post("telegram/events", telegramUpdate(), {
            "x-telegram-bot-api-secret-token": SECRETS.telegram,
          }),
        expect: (response) => expect(response.status).toBe(200),
      },
    ],
  },

  "POST app/api/loops/webhook/route.ts": standardWebhookCases({
    route: "loops/webhook",
    setting: "LOOPS_WEBHOOK_SIGNING_SECRET",
    body: JSON.stringify({ eventName: "made.up", contactIdentity: {} }),
  }),

  "POST app/api/recall/webhook/route.ts": standardWebhookCases({
    route: "recall/webhook",
    setting: "RECALL_WEBHOOK_SECRET",
    body: JSON.stringify({ event: "made.up" }),
  }),

  "GET app/api/image-proxy/route.ts": imageProxyCases("GET"),
  "HEAD app/api/image-proxy/route.ts": imageProxyCases("HEAD"),

  "POST app/api/mail-add-ins/outlook/token/route.ts": {
    refusals: [
      {
        name: "not set up",
        settings: { ...ADD_IN_SETTINGS, MICROSOFT_ADDIN_CLIENT_ID: undefined },
        build: async () => addInRequest(await addInToken()),
        status: 404,
      },
      {
        name: "token missing",
        settings: ADD_IN_SETTINGS,
        build: () => post("mail-add-ins/outlook/token", ""),
        status: 204,
      },
      {
        name: "token signed by another key",
        settings: ADD_IN_SETTINGS,
        build: async () => addInRequest(await addInToken({ key: "other" })),
        status: 204,
      },
      {
        name: "token changed after signing",
        settings: ADD_IN_SETTINGS,
        build: async () => {
          const [header, , signature] = (await addInToken()).split(".");
          const payload = Buffer.from(
            JSON.stringify({ ...addInClaims(), oid: "changed-oid" }),
          ).toString("base64url");
          return addInRequest(`${header}.${payload}.${signature}`);
        },
        status: 204,
      },
      {
        name: "token too old",
        settings: ADD_IN_SETTINGS,
        build: async () => addInRequest(await addInToken({ expired: true })),
        status: 204,
      },
      {
        name: "wrong audience",
        settings: ADD_IN_SETTINGS,
        build: async () =>
          addInRequest(await addInToken({ claims: { aud: "made-up-other" } })),
        status: 204,
      },
      {
        name: "wrong issuer",
        settings: ADD_IN_SETTINGS,
        build: async () =>
          addInRequest(
            await addInToken({
              claims: { iss: "https://issuer.example.invalid/v2.0" },
            }),
          ),
        status: 204,
      },
      {
        name: "wrong scope",
        settings: ADD_IN_SETTINGS,
        build: async () =>
          addInRequest(await addInToken({ claims: { scp: "Mail.Read" } })),
        status: 204,
      },
    ],
    controls: [
      {
        name: "right token reaches the account lookup",
        settings: ADD_IN_SETTINGS,
        build: async () => addInRequest(await addInToken()),
        expect: (response) => {
          expect(databasePaths()).toContain("prisma.account.findUnique");
          expect(response.status).toBe(204);
        },
      },
      {
        name: "right token with a known account answers the picture address",
        settings: ADD_IN_SETTINGS,
        build: async () => {
          state.databaseResults["prisma.account.findUnique"] = {
            emailAccount: { id: "account-made-up-1" },
          };
          return addInRequest(await addInToken());
        },
        expect: async (response) => {
          expect(response.status).toBe(200);
          expect(await response.text()).toBe(
            "https://pixel.example.invalid/t/made-up",
          );
        },
      },
    ],
  },
};

/** Methods whose refusals are proved in their own test file. */
const NAMED_TEST_FILES: Record<string, string> = {
  "POST app/api/raven/session-check/route.ts":
    "app/api/raven/session-check/route.test.ts",
  "GET app/api/wopi/files/[fileId]/route.ts": "app/api/wopi/files/wopi.test.ts",
  "POST app/api/wopi/files/[fileId]/route.ts":
    "app/api/wopi/files/wopi.test.ts",
  "GET app/api/wopi/files/[fileId]/contents/route.ts":
    "app/api/wopi/files/wopi.test.ts",
  "POST app/api/wopi/files/[fileId]/contents/route.ts":
    "app/api/wopi/files/wopi.test.ts",
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("provider-signed methods", () => {
  it.each(
    signatureMethods.map((method) => [methodKey(method)]),
  )("%s has refusal cases or a named test file", (key) => {
    const named = NAMED_TEST_FILES[key];
    if (named) {
      expect(existsSync(path.join(WEB_ROOT, named))).toBe(true);
      return;
    }
    expect(CASES[key]?.refusals.length ?? 0).toBeGreaterThan(0);
  });

  it("has no case for a method the scanner doesn't find", () => {
    const found = new Set(signatureMethods.map(methodKey));
    for (const key of [...Object.keys(CASES), ...Object.keys(NAMED_TEST_FILES)])
      expect(found).toContain(key);
  });
});

describe.each(
  signatureMethods
    .filter((method) => CASES[methodKey(method)])
    .map((method) => [methodKey(method), method] as const),
)("%s", (key, method) => {
  const cases = CASES[key];

  it.each(cases.refusals)("refuses: $name", async (refusal) => {
    Object.assign(state.settings, refusal.settings);

    const response = await call(method, await refusal.build());

    expect(response.status).toBe(refusal.status);
    await refusal.expect?.(response);
    expectNoWork();
  });

  if (cases.controls.length > 0) {
    it.each(cases.controls)("lets through: $name", async (control) => {
      Object.assign(state.settings, control.settings);

      const response = await call(method, await control.build());

      await control.expect(response);
      expect(state.network).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function slackCases({
  route,
  settings,
  unset,
  secret,
  body,
  contentType,
  control,
}: {
  route: string;
  settings: Settings;
  unset: Settings;
  secret: string;
  body: string;
  contentType: string;
  control: (response: Response) => Promise<void>;
}): ProviderCases {
  const signed = (options: Parameters<typeof slackHeaders>[0]) => () =>
    post(route, options.sentBody ?? body, {
      "content-type": contentType,
      ...slackHeaders(options),
    });
  return {
    refusals: [
      {
        name: "setting unset",
        settings: unset,
        build: signed({ secret, body }),
        status: 503,
      },
      {
        name: "signature missing",
        settings,
        build: () =>
          post(route, body, {
            "content-type": contentType,
            "x-slack-request-timestamp": String(Math.floor(Date.now() / 1000)),
          }),
        status: 401,
      },
      {
        name: "signature wrong",
        settings,
        build: signed({ secret: "wrong", body }),
        status: 401,
      },
      {
        name: "body changed after signing",
        settings,
        build: signed({ secret, body, sentBody: `${body} ` }),
        status: 401,
      },
      {
        name: "signature too old",
        settings,
        build: signed({
          secret,
          body,
          timestamp: Math.floor(Date.now() / 1000) - 3600,
        }),
        status: 401,
      },
    ],
    controls: [
      {
        name: "right signature is accepted",
        settings,
        build: signed({ secret, body }),
        expect: control,
      },
    ],
  };
}

function slackHeaders({
  secret,
  body,
  timestamp = Math.floor(Date.now() / 1000),
}: {
  secret: string;
  body: string;
  timestamp?: number;
  sentBody?: string;
}) {
  const signature = createHmac("sha256", secret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  return {
    "x-slack-request-timestamp": String(timestamp),
    "x-slack-signature": `v0=${signature}`,
  };
}

function standardWebhookCases({
  route,
  setting,
  body,
}: {
  route: string;
  setting: string;
  body: string;
}): ProviderCases {
  const settings = { [setting]: SECRETS.standard };
  const signed =
    (options: { secret?: string; timestamp?: number; sentBody?: string }) =>
    () => {
      const id = "msg_made_up";
      const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
      const key = Buffer.from(
        (options.secret ?? SECRETS.standard).replace(/^whsec_/, ""),
        "base64",
      );
      const signature = createHmac("sha256", key)
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");
      return post(route, options.sentBody ?? body, {
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": `v1,${signature}`,
      });
    };
  return {
    refusals: [
      {
        name: "setting unset",
        settings: { [setting]: undefined },
        build: signed({}),
        status: 503,
      },
      {
        name: "signature missing",
        settings,
        build: () =>
          post(route, body, {
            "webhook-id": "msg_made_up",
            "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
          }),
        status: 401,
      },
      {
        name: "signature wrong",
        settings,
        build: signed({
          secret: `whsec_${Buffer.from("wrong").toString("base64")}`,
        }),
        status: 401,
      },
      {
        name: "body changed after signing",
        settings,
        build: signed({ sentBody: `${body} ` }),
        status: 401,
      },
      {
        name: "signature too old",
        settings,
        build: signed({ timestamp: Math.floor(Date.now() / 1000) - 3600 }),
        status: 401,
      },
    ],
    controls: [
      {
        name: "right signature is accepted",
        settings,
        build: signed({}),
        expect: (response) => expect(response.status).toBe(200),
      },
    ],
  };
}

function imageProxyCases(method: "GET" | "HEAD"): ProviderCases {
  const settings = { IMAGE_PROXY_SIGNING_SECRET: SECRETS.imageProxy };
  const asset = "https://images.example.com/made-up.gif";
  const signedUrl = (
    options: { secret?: string; ttlSeconds?: number; now?: number } = {},
  ) =>
    buildSignedAssetProxyUrl({
      assetUrl: asset,
      proxyBaseUrl: `${BASE}/api/image-proxy`,
      signingSecret: options.secret ?? SECRETS.imageProxy,
      ttlSeconds: options.ttlSeconds,
      now: options.now,
    });
  const get = (url: string) => new NextRequest(url, { method });
  return {
    refusals: [
      {
        name: "setting unset",
        settings: { IMAGE_PROXY_SIGNING_SECRET: undefined },
        build: async () => get(await signedUrl()),
        status: 500,
      },
      {
        name: "signature missing",
        settings,
        build: () =>
          get(`${BASE}/api/image-proxy?u=${encodeURIComponent(asset)}`),
        status: 400,
      },
      {
        name: "signature wrong",
        settings,
        build: async () => get(await signedUrl({ secret: "wrong" })),
        status: 403,
      },
      {
        name: "address changed after signing",
        settings,
        build: async () => {
          const url = new URL(await signedUrl());
          url.searchParams.set("u", "https://images.example.com/changed.gif");
          return get(url.toString());
        },
        status: 403,
      },
      {
        name: "signature too old",
        settings,
        build: async () =>
          get(
            await signedUrl({
              ttlSeconds: 60,
              now: Date.now() - 30 * 24 * 60 * 60 * 1000,
            }),
          ),
        status: 410,
      },
    ],
    controls: [
      {
        name: "right signature reaches the image fetch",
        settings,
        build: async () => get(await signedUrl()),
        expect: () =>
          expect(work.createSafeImageProxyFetch).toHaveBeenCalledOnce(),
      },
    ],
  };
}

function addInClaims() {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: SECRETS.addInClientId,
    iss: `https://login.microsoftonline.com/${ADD_IN_TENANT}/v2.0`,
    tid: ADD_IN_TENANT,
    oid: "00000000-0000-4000-8000-0000000000bb",
    scp: "access_as_user",
    iat: now - 60,
    nbf: now - 60,
    exp: now + 600,
  };
}

async function addInToken(
  options: {
    key?: "other";
    expired?: boolean;
    claims?: Record<string, unknown>;
  } = {},
) {
  const claims: Record<string, unknown> = {
    ...addInClaims(),
    ...options.claims,
  };
  if (options.expired) {
    const now = Math.floor(Date.now() / 1000);
    claims.iat = now - 7200;
    claims.nbf = now - 7200;
    claims.exp = now - 3600;
  }
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "made-up-key" })
    .sign(
      options.key === "other" ? otherKeys.privateKey : addInKeys.privateKey,
    );
}

function addInRequest(token: string) {
  return post("mail-add-ins/outlook/token", "", {
    authorization: `Bearer ${token}`,
  });
}

function stripeRequest(
  payload: string,
  options: { secret?: string; body?: string; timestamp?: number } = {},
) {
  // Stripe's documented scheme: t=<seconds>,v1=HMAC-SHA256("<t>.<body>").
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", options.secret ?? SECRETS.stripe)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const header = `t=${timestamp},v1=${signature}`;
  return post("stripe/webhook", options.body ?? payload, {
    "stripe-signature": header,
  });
}

function lemonBody(customerId = "made-up-customer") {
  return JSON.stringify({
    meta: { event_name: "subscription_updated", custom_data: {} },
    data: { id: "made-up", attributes: { customer_id: customerId } },
  });
}

function lemonRequest(
  payload: string,
  options: { secret?: string; body?: string } = {},
) {
  const signature = createHmac("sha256", options.secret ?? SECRETS.lemon)
    .update(payload)
    .digest("hex");
  return post("lemon-squeezy/webhook", options.body ?? payload, {
    "x-signature": signature,
  });
}

function googleBody() {
  const data = Buffer.from(
    JSON.stringify({ emailAddress: "person@example.invalid", historyId: 1 }),
  ).toString("base64url");
  return JSON.stringify({
    message: { data, messageId: "made-up" },
    subscription: "made-up",
  });
}

function outlookBody(clientStates: (string | undefined)[]) {
  return JSON.stringify({
    value: clientStates.map((clientState, index) => ({
      subscriptionId: `sub-made-up-${index}`,
      clientState,
      changeType: "created",
      resource: `Users/made-up/Messages/msg-${index}`,
      resourceData: { id: `msg-${index}` },
    })),
  });
}

function teamsChatBody(clientStates: (string | undefined)[]) {
  return JSON.stringify({
    value: clientStates.map((clientState, index) => ({
      subscriptionId: `sub-made-up-${index}`,
      clientState,
      changeType: "created",
      resource: `/chats('19:made-up-${index}')/messages('msg-${index}')`,
      resourceData: { id: `msg-${index}` },
    })),
  });
}

function teamsActivity() {
  return JSON.stringify({
    type: "message",
    id: "made-up-activity",
    text: "made up",
    serviceUrl: "https://smba.example.invalid/",
    channelId: "msteams",
    from: { id: "29:made-up" },
    conversation: { id: "a:made-up" },
    recipient: { id: "28:made-up" },
  });
}

function telegramUpdate() {
  return JSON.stringify({ update_id: 1 });
}

function localAppleNotification() {
  return signLocalAppleNotification({
    notificationType: "DID_RENEW",
    transaction: {
      transactionId: "made-up-transaction",
      originalTransactionId: "made-up-original-transaction",
    },
  });
}

function teamsToken({
  key = teamsKeys.privateKey,
  audience = TEAMS_BOT_SETTINGS.TEAMS_BOT_APP_ID,
}: {
  key?: CryptoKey;
  audience?: string;
} = {}) {
  return new SignJWT({ serviceurl: "https://smba.example.invalid/" })
    .setProtectedHeader({ alg: "RS256", kid: "made-up-teams-key" })
    .setIssuer("https://api.botframework.com")
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);
}

/** Serves the made-up Bot Framework key list; any other host is blocked. */
function fakeHttpsRequest(...args: unknown[]) {
  const options = args[0] as { hostname?: string; path?: string };
  const onResponse = args.find((arg) => typeof arg === "function") as
    | ((res: PassThrough) => void)
    | undefined;
  const req = Object.assign(new EventEmitter(), {
    destroy: () => undefined,
    end: () => {
      const known =
        options.hostname === BOT_FRAMEWORK_KEYS.hostname &&
        options.path === BOT_FRAMEWORK_KEYS.path;
      if (!known) {
        state.network.push(`https://${options.hostname}${options.path}`);
        queueMicrotask(() =>
          req.emit("error", new Error("network blocked in tests")),
        );
        return req;
      }
      const res = Object.assign(new PassThrough(), { statusCode: 200 });
      onResponse?.(res);
      res.end(JSON.stringify(teamsKeyList));
      return req;
    },
  });
  return req as unknown as ReturnType<typeof https.request>;
}

function unsignedJwt(payload: object) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "ES256", x5c: [] })}.${encode(payload)}.made-up`;
}

function post(
  route: string,
  body: string,
  headers: Record<string, string> = {},
) {
  return new NextRequest(`${BASE}/api/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

async function call(method: RouteMethod, req: NextRequest) {
  state.request = req;
  const mod = routeModules.get(method.file);
  if (!mod) throw new Error(`${method.file} was not loaded`);
  const handler = mod[method.method] as (
    req: NextRequest,
    ctx: { params: Promise<Record<string, string>> },
  ) => Promise<Response>;
  return handler(req, { params: Promise.resolve({}) });
}

function expectNoWork() {
  expect(state.database).toEqual([]);
  expect(state.network).toEqual([]);
  for (const fn of WORK) expect(vi.mocked(fn)).not.toHaveBeenCalled();
}

function databasePaths() {
  return state.database.map((call) => call.path);
}

function resetMessagingBot() {
  const g = globalThis as {
    inboxZeroMessagingChatSdk?: unknown;
    inboxZeroMessagingAdapterRegistry?: unknown;
  };
  g.inboxZeroMessagingChatSdk = undefined;
  g.inboxZeroMessagingAdapterRegistry = undefined;
}

function recordingProxy(root: string): unknown {
  const make = (pathName: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop) => {
        if (prop === "then") return;
        return make(`${pathName}.${String(prop)}`);
      },
      apply: (_target, _this, args) => {
        state.database.push({ path: pathName, args });
        const fallback = pathName.endsWith(".findMany") ? [] : null;
        return Promise.resolve(state.databaseResults[pathName] ?? fallback);
      },
    });
  return make(root);
}
