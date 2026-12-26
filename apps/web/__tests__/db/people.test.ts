import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key" as string | undefined,
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!" as
    | string
    | undefined,
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key in settings
        ? settings[key as keyof typeof settings]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});

const world = vi.hoisted(() => ({
  boxes: new Map<string, unknown>(),
  signedIn: "pp-ana",
}));
vi.mock("@/utils/auth", () => ({
  auth: async () => ({
    user: { id: world.signedIn, email: `${world.signedIn}@example.invalid` },
  }),
}));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: async ({
    userId,
    emailAccountId,
  }: {
    userId: string;
    emailAccountId: string;
  }) => (userId === emailAccountId ? `${userId}@example.invalid` : null),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: () => undefined,
}));
vi.mock("@/utils/email/local-mail-sync-budget", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/utils/email/local-mail-sync-budget")
    >();
  return {
    ...actual,
    withLocalMailSyncBudget: async (
      _input: unknown,
      operation: (signal: AbortSignal) => Promise<unknown>,
    ) => await operation(new AbortController().signal),
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: async ({
    emailAccountId,
  }: {
    emailAccountId: string;
  }) => {
    const box = world.boxes.get(emailAccountId) as { gmail: unknown };
    if (!box) throw new Error("token failure");
    return box.gmail;
  },
}));

import { NextRequest } from "next/server";
import prisma from "@/utils/prisma";
import { GET as getEmailsRoute } from "@/app/api/user/people/[contactId]/emails/route";
import { GET as getFilesRoute } from "@/app/api/user/people/[contactId]/files/route";
import { GET as getOpenItemsRoute } from "@/app/api/user/people/[contactId]/open-items/route";
import { GET as getProjectsRoute } from "@/app/api/user/people/[contactId]/projects/route";
import { GET as getPersonRoute } from "@/app/api/user/people/[contactId]/route";
import { GET as getTimelineRoute } from "@/app/api/user/people/[contactId]/timeline/route";
import { GET as getPeopleRoute } from "@/app/api/user/people/route";
import { decideOpenItemAction } from "@/utils/actions/people";
import {
  setContactLinkedinAction,
  undoContactDecisionAction,
} from "@/utils/actions/contact-linkedin";
import { runEngineSync } from "@/utils/engine/run";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { fakeContact } from "@/__tests__/helpers/engine-fake-books";
import { FakeMailbox } from "@/__tests__/helpers/gmail-fake";
import {
  sendLinkedinDecision,
  sendOpenItemDecision,
  undoDecision,
} from "@/utils/engine/client";
import {
  ensureEngineConnection,
  ensurePerson,
  retireConnection,
} from "@/utils/engine/identity";
import { enqueueEngineItems, runLane } from "@/utils/engine/outbox";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { createRunClock } from "@/utils/engine/run-clock";
import { readEmails, readEverything, readFiles } from "@/utils/people/activity";
import { listPeople } from "@/utils/people/list";
import { readOpenItems } from "@/utils/people/open-items";
import { readPerson } from "@/utils/people/person";
import { ProjectUnavailableError } from "@/utils/projects/access";
import {
  addItems,
  addPerson,
  createProject,
  deleteProject,
  leaveProject,
} from "@/utils/projects/actions";
import { runProjectWorker } from "@/utils/projects/worker";

vi.setConfig({ testTimeout: 120_000 });

const users = ["pp-ana", "pp-ben"];
const anaContact = "pp-ana-c1";
const benContact = "pp-ben-c1";
let engine: FakeEngine;
let anaMailbox: FakeMailbox;
let benMailbox: FakeMailbox;

describe.skipIf(!process.env.RUN_DB_TESTS)("People pages", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      engine.fetch(url, init),
    );
    for (const level of ["log", "error", "warn", "info"] as const)
      vi.spyOn(console, level).mockImplementation(() => undefined);
    registerEngineFeed("gmail", mailFeed);
    anaMailbox = new FakeMailbox();
    benMailbox = new FakeMailbox();
    world.boxes = new Map<string, unknown>([
      ["pp-ana", anaMailbox],
      ["pp-ben", benMailbox],
    ]);
    await seedUser("pp-ana");
    await seedUser("pp-ben");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unregisterEngineFeed("gmail");
  });
  afterAll(cleanup);

  it("two people: neither sees the other's contacts, page, timeline, files, open items or LinkedIn link, nor changes them, by contact id, thread or decision id", async () => {
    const ana = await setUp("pp-ana", anaContact, "ann@one.example");
    const ben = await setUp("pp-ben", benContact, "bea@two.example");
    engine.people.openItemsOf.set(anaContact, [
      {
        kind: "reply",
        thread: "th-ana",
        waiting_on: "me",
        contact_id: anaContact,
        item: { connection_id: ana.connectionId, item_id: "pp-ana-m1" },
        date: "2026-12-01T10:00:00Z",
        quiet: false,
      },
    ]);

    // Each sees only their own people.
    expect((await listPeople("pp-ana", { automatic: false })).rows).toEqual([
      expect.objectContaining({ id: anaContact }),
    ]);
    expect((await listPeople("pp-ben", { automatic: false })).rows).toEqual([
      expect.objectContaining({ id: benContact }),
    ]);

    // Ben asks for Ana's contact by its id: the same answer as for no contact.
    const unavailable = new ProjectUnavailableError().message;
    await expect(readPerson("pp-ben", anaContact)).rejects.toThrow(unavailable);
    await expect(readPerson("pp-ben", "no-such")).rejects.toThrow(unavailable);
    await expect(
      readEverything("pp-ben", "pp-ben", anaContact),
    ).rejects.toThrow(unavailable);
    await expect(readEmails("pp-ben", "pp-ben", anaContact)).rejects.toThrow(
      unavailable,
    );
    await expect(readFiles("pp-ben", "pp-ben", anaContact)).rejects.toThrow(
      unavailable,
    );
    await expect(readOpenItems("pp-ben", anaContact)).rejects.toThrow(
      unavailable,
    );

    // Ben changes nothing of Ana's: by contact id, thread or decision id.
    const anaDecision = await sendLinkedinDecision(ana.subject, {
      kind: "linkedin",
      action: "set",
      contact: anaContact,
      url: "https://www.linkedin.com/in/ann-made-up",
    });
    await expect(
      sendLinkedinDecision(ben.subject, {
        kind: "linkedin",
        action: "refuse",
        contact: anaContact,
        url: "https://www.linkedin.com/in/ann-made-up",
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      sendOpenItemDecision(ben.subject, {
        kind: "open_item",
        action: "done",
        thread: "th-ana",
        contact: anaContact,
      }),
    ).rejects.toMatchObject({ status: 404 });
    // The same thread without a contact is only Ben's own decision.
    await sendOpenItemDecision(ben.subject, {
      kind: "open_item",
      action: "done",
      thread: "th-ana",
    });
    await expect(
      undoDecision(ben.subject, anaDecision.decision.id),
    ).rejects.toMatchObject({ status: 404 });

    expect((await readPerson("pp-ana", anaContact)).linkedin).toEqual({
      url: "https://www.linkedin.com/in/ann-made-up",
    });
    expect(await readOpenItems("pp-ana", anaContact)).toHaveLength(1);
    const own = await readEverything("pp-ana", "pp-ana", anaContact);
    expect(own.rows).toHaveLength(1);
    // The row's key says nothing of the provider's ids.
    expect(own.rows[0].key).not.toContain("pp-ana");
    expect(own.rows[0].open).toMatchObject({
      type: "internal",
      href: expect.stringContaining("/pp-ana/mail?thread-id="),
    });
  });

  it("through the real routes and actions, a second person sees and changes nothing of the first one's", async () => {
    const ana = await setUp("pp-ana", anaContact, "ann@one.example");
    await setUp("pp-ben", benContact, "bea@two.example");
    engine.people.openItemsOf.set(anaContact, [
      {
        kind: "reply",
        thread: "th-ana",
        waiting_on: "me",
        contact_id: anaContact,
        item: { connection_id: ana.connectionId, item_id: "pp-ana-m1" },
        date: "2026-12-01T10:00:00Z",
        quiet: false,
      },
    ]);

    world.signedIn = "pp-ana";
    const set = await setContactLinkedinAction("pp-ana", {
      contactId: anaContact,
      url: "https://www.linkedin.com/in/ann-made-up",
    });
    const anaDecision = set?.data?.decisionId as string;
    expect(anaDecision).toEqual(expect.any(String));
    const doneByAna = await decideOpenItemAction("pp-ana", {
      action: "keep",
      thread: "th-ana",
      contactId: anaContact,
    });
    const anaOpenDecision = doneByAna?.data?.decisionId as string;
    expect(anaOpenDecision).toEqual(expect.any(String));

    world.signedIn = "pp-ben";
    const nothing = { status: "unavailable" };
    for (const get of [
      getPersonRoute,
      getTimelineRoute,
      getEmailsRoute,
      getFilesRoute,
      getOpenItemsRoute,
      getProjectsRoute,
    ])
      expect(await answerOf(get, "pp-ben", anaContact)).toEqual(nothing);
    expect(await answerOf(getPeopleRoute, "pp-ben")).toMatchObject({
      status: "ok",
      data: { rows: [expect.objectContaining({ id: benContact })] },
    });

    const refused = await decideOpenItemAction("pp-ben", {
      action: "done",
      thread: "th-ana",
      contactId: anaContact,
    });
    expect(refused?.data).toBeUndefined();
    expect(refused?.serverError).toBe("This was not found.");
    for (const decision of [anaDecision, anaOpenDecision]) {
      const undone = await undoContactDecisionAction("pp-ben", {
        decisionId: decision,
      });
      expect(undone?.serverError).toBe(
        "This could not be undone. Try again in a moment.",
      );
    }

    world.signedIn = "pp-ana";
    expect(await answerOf(getPersonRoute, "pp-ana", anaContact)).toMatchObject({
      status: "ok",
      data: { linkedin: { url: "https://www.linkedin.com/in/ann-made-up" } },
    });
    expect(
      await answerOf(getOpenItemsRoute, "pp-ana", anaContact),
    ).toMatchObject({
      status: "ok",
      data: [expect.objectContaining({ thread: "th-ana" })],
    });

    // The refusals above left her own decisions as they were.
    for (const decision of [anaDecision, anaOpenDecision]) {
      const undone = await undoContactDecisionAction("pp-ana", {
        decisionId: decision,
      });
      expect(undone?.serverError).toBeUndefined();
    }
  });

  it("a person who has left the organization is told this page isn't available", async () => {
    await setUp("pp-ana", anaContact, "ann@one.example");
    world.signedIn = "pp-ana";
    expect(await answerOf(getPersonRoute, "pp-ana", anaContact)).toMatchObject({
      status: "ok",
    });

    await prisma.member.deleteMany({ where: { emailAccountId: "pp-ana" } });
    await runEngineSync();
    expect(
      await prisma.enginePerson.count({
        where: { userId: "pp-ana", retiredAt: null },
      }),
    ).toBe(0);

    const nothing = { status: "unavailable" };
    for (const get of [
      getPersonRoute,
      getTimelineRoute,
      getEmailsRoute,
      getFilesRoute,
      getOpenItemsRoute,
      getProjectsRoute,
    ])
      expect(await answerOf(get, "pp-ana", anaContact)).toEqual(nothing);
    expect(await answerOf(getPeopleRoute, "pp-ana")).toEqual(nothing);
    const decided = await decideOpenItemAction("pp-ana", {
      action: "done",
      thread: "th-ana",
      contactId: anaContact,
    });
    expect(decided?.data).toBeUndefined();
    expect(decided?.serverError).toBe("Contacts are not available.");
  });

  it("a mailbox unlinked a moment ago shows nothing", async () => {
    const ana = await setUp("pp-ana", anaContact, "ann@one.example");
    engine.people.openItemsOf.set(anaContact, [
      {
        kind: "reply",
        thread: "th-ana",
        waiting_on: "me",
        contact_id: anaContact,
        item: { connection_id: ana.connectionId, item_id: "pp-ana-m1" },
        date: "2026-12-01T10:00:00Z",
        quiet: false,
      },
    ]);
    expect(
      (await readEverything("pp-ana", "pp-ana", anaContact)).rows,
    ).toHaveLength(1);
    expect(
      (await readEmails("pp-ana", "pp-ana", anaContact)).rows,
    ).toHaveLength(1);
    expect(await readOpenItems("pp-ana", anaContact)).toHaveLength(1);

    await retireConnection(ana.connectionId);
    expect((await readEverything("pp-ana", "pp-ana", anaContact)).rows).toEqual(
      [],
    );
    expect((await readEmails("pp-ana", "pp-ana", anaContact)).rows).toEqual([]);
    expect(await readOpenItems("pp-ana", anaContact)).toEqual([]);
  });

  it("a project left or deleted shows no row", async () => {
    await setUp("pp-ana", anaContact, "ann@one.example");
    const ben = await setUp("pp-ben", benContact, "bea@two.example");
    const { id } = await createProject("pp-ben", {
      name: "Harbor",
      kind: "project",
    });
    await addPerson("pp-ben", id, "pp-ana");
    await addItems("pp-ben", id, {
      kind: "thread",
      emailAccountId: "pp-ben",
      id: "t-pp-ben-m1",
    });
    await finish();
    const shared = [...engine.projects.shares.values()][0];
    expect(shared.connectionId).toBe(ben.connectionId);

    // Ben's copy comes up on Ana's timeline as a colleague's item.
    engine.people.timeline.set(anaContact, [
      {
        ...timelineItem(ben.connectionId, "pp-ben-m1", "pp-ben"),
        direction: "with",
        shared: true,
      },
    ]);
    const shown = await readEverything("pp-ana", "pp-ana", anaContact);
    expect(shown.rows).toHaveLength(1);
    expect(shown.rows[0].inProject?.id).toBe(id);
    expect(shown.rows[0].open).toEqual({
      type: "internal",
      href: `/pp-ana/projects/${id}?item=${encodeURIComponent(shared.id)}`,
    });

    await leaveProject("pp-ana", id, { takeOut: false });
    expect((await readEverything("pp-ana", "pp-ana", anaContact)).rows).toEqual(
      [],
    );

    // Back in, then the owner deletes it.
    await addPerson("pp-ben", id, "pp-ana");
    expect(
      (await readEverything("pp-ana", "pp-ana", anaContact)).rows,
    ).toHaveLength(1);
    await deleteProject("pp-ben", id, new Date(Date.now() - 61_000));
    expect((await readEverything("pp-ana", "pp-ana", anaContact)).rows).toEqual(
      [],
    );
  });
});

// The JSON a page gets from one of the routes, as the signed-in person.
async function answerOf(
  get: (request: NextRequest, context: never) => Promise<Response>,
  emailAccountId: string,
  contactId?: string,
) {
  const request = new NextRequest("http://localhost/api/user/people", {
    headers: { "X-Email-Account-ID": emailAccountId },
  });
  const context = { params: Promise.resolve({ contactId }) } as never;
  const response = await get(request, context);
  expect(response.status).toBe(200);
  return response.json();
}

// A mailbox known to the engine with one email from the person's contact, and
// the contact with its timeline.
async function setUp(userId: string, contactId: string, address: string) {
  const person = await ensurePerson(userId, new Date());
  const link = await ensureEngineConnection({
    source: "gmail",
    sourceRowId: userId,
  });
  const box = world.boxes.get(userId) as FakeMailbox;
  box.add({ id: `${userId}-m1`, threadId: `t-${userId}-m1`, html: "<p>x</p>" });
  await enqueueEngineItems({
    source: "gmail",
    sourceRowId: userId,
    items: [
      {
        item_id: `${userId}-m1`,
        kind: "email",
        version: 1,
        op: "upsert",
        title: `Made-up title of ${userId}`,
        people: [{ address, name: "Made Up", role: "from" }],
        dates: { sent_at: "2026-12-01T10:00:00Z" },
        container: { thread: `t-${userId}-m1` },
        links: { provider_thread_id: `t-${userId}-m1` },
      },
    ],
  });
  await runLane(link!.connectionId, createRunClock(new Date()));
  engine.people.contacts.set(person.id, [
    fakeContact({
      id: contactId,
      name: "Made Up",
      addresses: [address],
      item_count: 1,
      newest_date: "2026-12-01T10:00:00Z",
    }),
  ]);
  engine.people.timeline.set(contactId, [
    {
      ...timelineItem(link!.connectionId, `${userId}-m1`, userId),
      direction: "from",
    },
  ]);
  return {
    connectionId: link!.connectionId,
    subject: { personId: person.id, orgId: person.orgId },
  };
}

function timelineItem(connectionId: string, itemId: string, userId: string) {
  return {
    connection_id: connectionId,
    item_id: itemId,
    kind: "email",
    version: 1,
    op: "upsert",
    source: "gmail",
    matched: [],
    title: `Made-up title of ${userId}`,
    dates: { sent_at: "2026-12-01T10:00:00Z" },
    container: { thread: `t-${itemId}` },
    links: { provider_thread_id: `t-${itemId}` },
  };
}

async function finish() {
  for (let i = 0; i < 6; i++) {
    await prisma.projectItem.updateMany({
      data: { nextTryAt: new Date(0), leaseUntil: null },
    });
    await runProjectWorker({ budgetMs: 20_000 });
  }
}

async function seedUser(id: string) {
  await prisma.user.create({
    data: { id, email: `${id}@example.invalid`, name: id },
  });
  const account = await prisma.account.create({
    data: { userId: id, provider: "google", providerAccountId: `${id}-google` },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email: `${id}@example.invalid`,
      userId: id,
      accountId: account.id,
    },
  });
  await prisma.organization.upsert({
    where: { id: "pp-org" },
    create: { id: "pp-org", name: "pp-org", slug: "pp-org" },
    update: {},
  });
  await prisma.member.create({
    data: { organizationId: "pp-org", emailAccountId: id },
  });
}

async function cleanup() {
  await prisma.projectItem.deleteMany();
  await prisma.projectCopy.deleteMany();
  await prisma.projectHidden.deleteMany();
  await prisma.engineOutbox.deleteMany();
  await prisma.engineConnection.deleteMany();
  await prisma.enginePerson.deleteMany();
  await prisma.member.deleteMany({
    where: { emailAccountId: { startsWith: "pp-" } },
  });
  await prisma.organization.deleteMany({ where: { id: "pp-org" } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}
