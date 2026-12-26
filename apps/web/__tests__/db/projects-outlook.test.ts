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
  boxes: new Map<string, { client: unknown }>(),
  store: new Map<string, unknown>(),
  // How many of the next budgeted requests are refused as "mailbox busy".
  busy: 0,
  // Requests let through before the busy ones start.
  free: 0,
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
    ) => {
      if (world.free > 0) world.free--;
      else if (world.busy > 0) {
        world.busy--;
        throw new actual.LocalMailSyncPausedError(10);
      }
      return await operation(new AbortController().signal);
    },
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getOutlookClientForEmail: async ({
    emailAccountId,
  }: {
    emailAccountId: string;
  }) => {
    const box = world.boxes.get(emailAccountId);
    if (!box) throw new Error("token failure");
    return box.client;
  },
  getGmailClientForEmail: async () => {
    throw new Error("not a Gmail mailbox");
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    get: async (key: string) => world.store.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      world.store.set(key, value);
      return "OK";
    },
  },
}));

import prisma from "@/utils/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { ProjectOutlook } from "@/__tests__/helpers/outlook-project-fake";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { ensureEngineConnection } from "@/utils/engine/identity";
import { enqueueEngineItems, runLane } from "@/utils/engine/outbox";
import { createRunClock } from "@/utils/engine/run-clock";
import { addItems, createProject } from "@/utils/projects/actions";
import { ProjectRefusedError } from "@/utils/projects/access";
import { readFileBytes, readItemDetail } from "@/utils/projects/item";
import { readProject } from "@/utils/projects/read";
import { runProjectWorker } from "@/utils/projects/worker";
import { addableSources } from "@/utils/projects/sources";

vi.setConfig({ testTimeout: 120_000 });

let engine: FakeEngine;
let box: ProjectOutlook;

describe.skipIf(!process.env.RUN_DB_TESTS)("Project pages, Outlook", () => {
  beforeEach(async () => {
    await cleanup();
    settings.ENGINE_URL = "http://engine.invalid";
    settings.ENGINE_SERVICE_KEY = "made-up-service-key";
    settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
    engine = new FakeEngine();
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      engine.fetch(url, init),
    );
    for (const level of ["log", "error", "warn", "info"] as const)
      vi.spyOn(console, level).mockImplementation(() => undefined);
    registerEngineFeed("microsoft_mail", mailFeed);
    box = new ProjectOutlook();
    world.boxes = new Map([["pj-oli", box]]);
    world.store.clear();
    world.busy = 0;
    world.free = 0;
    await seedUser("pj-oli");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unregisterEngineFeed("microsoft_mail");
  });
  afterAll(cleanup);

  it("Add to project is offered for Outlook mail once its feed is registered", () => {
    expect(addableSources()).toContain("microsoft_mail");
    unregisterEngineFeed("microsoft_mail");
    expect(addableSources()).not.toContain("microsoft_mail");
  });

  it("a conversation is added with its attachments; drafts and Deleted Items stay out; Bcc is never read", async () => {
    box.add({
      id: "o1",
      conversationId: "conv-1",
      subject: "Made-up plan",
      body: '<p>OUTLOOKBODY</p><img src="cid:logo">',
      to: ["dana@example.invalid"],
      cc: ["eli@example.invalid"],
      attachments: [
        {
          id: "a1",
          name: "plan.pdf",
          contentType: "application/pdf",
          size: 9,
          isInline: false,
        },
        {
          id: "a2",
          name: "logo.png",
          contentType: "image/png",
          size: 4,
          isInline: true,
        },
      ],
    });
    box.contentIds.set("a2", "logo");
    box.bytes.set("a1", Buffer.from("PDFBYTES!"));
    box.bytes.set("a2", Buffer.from("PNG!"));
    box.add({
      id: "o2",
      conversationId: "conv-1",
      parentFolderId: "F-deleteditems",
    });
    box.add({ id: "o3", conversationId: "conv-1", isDraft: true });
    await index(["o1", "o1/file/1", "o2", "o3"]);
    const { id } = await createProject("pj-oli", {
      name: "Harbor",
      kind: "project",
    });
    const added = await addItems("pj-oli", id, {
      kind: "thread",
      emailAccountId: "pj-oli",
      id: "conv-1",
    });
    expect(added.itemIds).toEqual(["o1"]);
    await finish();
    const shown = await readProject("pj-oli", id);
    expect(shown.items.map((i) => [i.kind, i.state, i.title]).sort()).toEqual([
      ["email", "ready", "Made-up plan"],
      ["file", "ready", "plan.pdf"],
    ]);
    expect(shown.items.find((i) => i.kind === "email")?.openInEmails).toEqual({
      emailAccountId: "pj-oli",
      messageId: "o1",
    });
    const mail = shown.items.find((i) => i.kind === "email")!;
    const detail = await readItemDetail("pj-oli", id, mail.id);
    expect(detail.kind === "email" && detail.html).toContain("OUTLOOKBODY");
    expect(detail.kind === "email" && detail.html).toContain("data:image/png");
    expect(detail.kind === "email" && detail.cc.map((p) => p.address)).toEqual([
      "eli@example.invalid",
    ]);
    const file = shown.items.find((i) => i.kind === "file")!;
    const bytes = await readFileBytes("pj-oli", id, file.id);
    expect((await drain(bytes.stream)).toString()).toBe("PDFBYTES!");
    const stored = JSON.stringify(
      await prisma.projectCopy.findMany({ select: { meta: true, html: true } }),
    );
    expect(stored).not.toContain("BCCSECRET");
    expect(box.asked.join(" ")).not.toContain("bccRecipients");
  });

  it("a conversation is added although the mailbox is busy for a moment; if it stays busy the person is told", async () => {
    box.add({ id: "b1", conversationId: "conv-busy" });
    await index(["b1"]);
    const { id } = await createProject("pj-oli", {
      name: "Harbor",
      kind: "project",
    });
    world.busy = 2;
    const added = await addItems("pj-oli", id, {
      kind: "thread",
      emailAccountId: "pj-oli",
      id: "conv-busy",
    });
    expect(added.itemIds).toEqual(["b1"]);
    world.busy = 50;
    await expect(
      addItems("pj-oli", id, {
        kind: "thread",
        emailAccountId: "pj-oli",
        id: "conv-busy",
      }),
    ).rejects.toThrow(ProjectRefusedError);
  });

  it("the folder lookups of a conversation wait for a busy mailbox too", async () => {
    box.add({ id: "f1", conversationId: "conv-folders" });
    await index(["f1"]);
    const { id } = await createProject("pj-oli", {
      name: "Harbor",
      kind: "project",
    });
    // The list is let through, then the sync holds the mailbox for two asks.
    world.free = 1;
    world.busy = 2;
    const added = await addItems("pj-oli", id, {
      kind: "thread",
      emailAccountId: "pj-oli",
      id: "conv-folders",
    });
    expect(added.itemIds).toEqual(["f1"]);
  });

  it("an Outlook email from 14 months ago, named by a waiting row, passes the age check", async () => {
    box.add({
      id: "old",
      conversationId: "conv-old",
      received: Date.now() - 14 * 30 * 24 * 3600 * 1000,
    });
    const { id } = await createProject("pj-oli", {
      name: "Harbor",
      kind: "project",
    });
    await addItems("pj-oli", id, {
      kind: "message",
      emailAccountId: "pj-oli",
      id: "old",
    });
    await finish();
    expect((await readProject("pj-oli", id)).items.map((i) => i.state)).toEqual(
      ["ready"],
    );
    expect(engine.projects.copiesOf(id)).toHaveLength(1);
  });

  it("an Outlook message in Deleted Items cannot be added: its copy is refused with a reason", async () => {
    box.add({ id: "gone", parentFolderId: "F-deleteditems" });
    await index(["gone"]);
    const { id } = await createProject("pj-oli", {
      name: "Harbor",
      kind: "project",
    });
    await addItems("pj-oli", id, {
      kind: "message",
      emailAccountId: "pj-oli",
      id: "gone",
    });
    await finish();
    const [row] = await prisma.projectItem.findMany();
    expect(row.state).toBe("failed");
    expect(row.failReason).toBe("deleted");
    expect(engine.projects.copiesOf(id)).toHaveLength(0);
  });
});

async function index(itemIds: string[]) {
  await enqueueEngineItems({
    source: "microsoft_mail",
    sourceRowId: "pj-oli",
    items: itemIds.map((item_id) => ({
      item_id,
      kind: item_id.includes("/file/") ? ("file" as const) : ("email" as const),
      version: 1,
      op: "upsert" as const,
      title: `Made-up ${item_id}`,
    })),
  });
  const link = await ensureEngineConnection({
    source: "microsoft_mail",
    sourceRowId: "pj-oli",
  });
  await runLane(link!.connectionId, createRunClock(new Date()));
}

async function finish() {
  for (let i = 0; i < 6; i++) {
    await prisma.projectItem.updateMany({
      data: { nextTryAt: new Date(0), leaseUntil: null },
    });
    await runProjectWorker({ budgetMs: 20_000 });
  }
}

async function drain(stream: ReadableStream<Uint8Array>) {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function seedUser(id: string) {
  await prisma.user.create({
    data: { id, email: `${id}@example.invalid`, name: id },
  });
  const account = await prisma.account.create({
    data: {
      userId: id,
      provider: "microsoft",
      providerAccountId: `${id}-microsoft`,
    },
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
    where: { id: "org-ol" },
    create: { id: "org-ol", name: "org-ol", slug: "org-ol" },
    update: {},
  });
  await prisma.member.create({
    data: { organizationId: "org-ol", emailAccountId: id },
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
    where: { emailAccountId: { startsWith: "pj-oli" } },
  });
  await prisma.organization.deleteMany({ where: { id: "org-ol" } });
  await prisma.user.deleteMany({ where: { id: { startsWith: "pj-oli" } } });
}
