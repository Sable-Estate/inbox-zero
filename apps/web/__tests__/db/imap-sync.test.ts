import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const state = vi.hoisted(() => ({
  afterTasks: [] as (() => unknown)[],
}));

vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key === "NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS"
        ? true
        : Reflect.get(target, key),
  });
  return { ...original, env };
});
vi.mock("next/server", async () => ({
  ...(await vi.importActual("next/server")),
  after: (task: () => unknown) => {
    state.afterTasks.push(task);
  },
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    set: vi.fn(async () => "OK"),
    get: vi.fn(async () => null),
    eval: vi.fn(async () => 1),
    exists: vi.fn(async () => 0),
    del: vi.fn(async () => 1),
  },
}));
vi.mock("@/utils/mailbox-push", () => ({ notifyMailboxChanged: vi.fn() }));
vi.mock("@/utils/posthog", () => ({ trackError: vi.fn() }));
vi.mock("@/utils/ai/choose-rule/run-rules", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/utils/ai/choose-rule/run-rules")>();
  return { ...original, runRules: vi.fn(original.runRules) };
});

import { runRules } from "@/utils/ai/choose-rule/run-rules";
import { notifyMailboxChanged } from "@/utils/mailbox-push";
import { ActionType } from "@/generated/prisma/enums";
import { saveImapMailbox } from "@/utils/imap/connection-store";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { listImapMailboxesToSync, runImapSync } from "@/utils/imap/run-sync";
import { networkFor, rawMessage, settingsFor } from "@/utils/imap/test-helpers";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const logger = createScopedLogger("imap-sync-test");
const USER = "imapsync-user";
const SENDER = "Sender <sender@example.test>";
const servers: FakeMailServer[] = [];
let counter = 0;

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!process.env.RUN_DB_TESTS)("IMAP sync", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    state.afterTasks = [];
    await cleanup();
    await prisma.user.create({
      data: { id: USER, email: "imapsync-user@example.invalid" },
    });
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });
  afterAll(cleanup);

  it("reads a mailbox with a rule, leaves old mail alone and acts on new mail once", async () => {
    const box = await linkMailbox({ withRule: true });
    box.server.addMessage("INBOX", message("Old"), { date: new Date() });

    const first = await run(box);
    expect(first.status).toBe("synced");
    expect(runRules).not.toHaveBeenCalled();

    box.server.addMessage("INBOX", message("New"), { date: new Date() });
    const second = await run(box);
    expect(second.status).toBe("synced");
    expect(runRules).toHaveBeenCalledTimes(1);
    expect(box.server.folders.get("Archive")?.messages).toHaveLength(1);
    expect(box.server.folders.get("INBOX")?.messages).toHaveLength(1);

    await run(box);
    expect(runRules).toHaveBeenCalledTimes(1);
  });

  it("for the refresh stores new mail without running the rules, and the next run does", async () => {
    const box = await linkMailbox({ withRule: true });
    await run(box);

    box.server.addMessage("INBOX", message("New"), { date: new Date() });
    const refreshed = await run(box, { deferRules: true });
    expect(refreshed).toMatchObject({ status: "synced" });
    expect(runRules).not.toHaveBeenCalled();

    await run(box);
    expect(runRules).toHaveBeenCalledTimes(1);
    await run(box);
    expect(runRules).toHaveBeenCalledTimes(1);
  });

  it("stores a message the server keeps giving without a body from its headers, marked incomplete", async () => {
    const box = await linkMailbox({ withRule: true });
    await run(box);
    box.server.addMessage("INBOX", message("No body"), { date: new Date() });
    box.server.addFault({
      command: "FETCH",
      action: "noBody",
      folder: "INBOX",
      when: "always",
    });
    const rows = () =>
      prisma.imapMessageIndex.findMany({
        // The rule moves each message on, so every folder counts.
        where: { emailAccountId: box.id },
        select: { subject: true, bodyMissing: true },
        orderBy: { subject: "asc" },
      });

    await run(box);
    await run(box);
    expect(await rows()).toEqual([]);

    await run(box);
    expect(await rows()).toEqual([{ subject: "No body", bodyMissing: true }]);

    box.server.faults.length = 0;
    box.server.addMessage("INBOX", message("Whole"), { date: new Date() });
    await run(box);
    expect(await rows()).toContainEqual({
      subject: "Whole",
      bodyMissing: false,
    });
  });

  it("keeps Sent as it was when Sent refuses the search, and still acts on new mail in the inbox", async () => {
    const box = await linkMailbox({ withRule: true });
    await run(box);
    box.server.addMessage("Sent", message("Mine 1"), { date: new Date() });
    box.server.addMessage("Sent", message("Mine 2"), { date: new Date() });
    await run(box);
    const sentRows = () =>
      prisma.imapMessageIndex.findMany({
        where: { emailAccountId: box.id, folder: "Sent" },
        select: { messageId: true, subject: true },
        orderBy: { uid: "asc" },
      });
    const rowsBefore = await sentRows();
    expect(rowsBefore.map((r) => r.subject)).toEqual(["Mine 1", "Mine 2"]);
    const stateBefore = await sentState(box.id);

    box.server.folders.get("Sent")?.messages.splice(0, 1);
    box.server.addMessage("Sent", message("Mine 3"), { date: new Date() });
    box.server.addMessage("INBOX", message("New"), { date: new Date() });
    box.server.addFault({
      command: "SEARCH",
      action: "refuse",
      folder: "Sent",
      when: "always",
    });
    vi.mocked(notifyMailboxChanged).mockClear();
    const searchesBefore = sentSearches(box.server);

    const result = await run(box);
    expect(sentSearches(box.server)).toBeGreaterThan(searchesBefore);
    expect(await sentRows()).toEqual(rowsBefore);
    expect(await sentState(box.id)).toEqual(stateBefore);
    expect(result).toMatchObject({ status: "synced", failedFolders: ["Sent"] });
    expect(runRules).toHaveBeenCalledTimes(1);
    expect(notifyMailboxChanged).toHaveBeenCalled();
  });

  it("lists a healthy mailbox before one whose server is down", async () => {
    const a = await linkMailbox({ withRule: true, name: "a" });
    const b = await linkMailbox({ withRule: true, name: "b" });
    await prisma.imapConnection.update({
      where: { emailAccountId: b.id },
      data: { lastSyncAt: new Date(Date.now() - 3_600_000) },
    });
    await a.server.close();
    const outcome = await run(a).then(
      (r) => r.status,
      () => "failed",
    );
    expect(outcome).not.toBe("synced");
    expect(await listImapMailboxesToSync(1)).toEqual([b.id]);
  });

  it("lists a healthy mailbox before one that is skipped", async () => {
    const a = await linkMailbox({ withRule: false, name: "a" });
    const b = await linkMailbox({ withRule: true, name: "b" });
    await prisma.imapConnection.update({
      where: { emailAccountId: b.id },
      data: { lastSyncAt: new Date(Date.now() - 3_600_000) },
    });
    expect(await run(a)).toEqual({ status: "skipped" });
    expect(await listImapMailboxesToSync(1)).toEqual([b.id]);
  });

  it("leaves out a mailbox whose backoff is in the future", async () => {
    const a = await linkMailbox({ withRule: true, name: "a" });
    await prisma.imapConnection.update({
      where: { emailAccountId: a.id },
      data: { syncBackoffUntil: new Date(Date.now() + 600_000) },
    });
    expect(await listImapMailboxesToSync()).not.toContain(a.id);
    await prisma.imapConnection.update({
      where: { emailAccountId: a.id },
      data: { syncBackoffUntil: new Date(Date.now() - 1000) },
    });
    expect(await listImapMailboxesToSync()).toContain(a.id);
  });

  it("keeps the place of a mailbox that was listed but not run", async () => {
    const a = await linkMailbox({ withRule: true, name: "a" });
    await listImapMailboxesToSync();
    const row = await prisma.imapConnection.findUnique({
      where: { emailAccountId: a.id },
    });
    expect(row?.lastSyncAt).toBeNull();
  });
});

type Box = Awaited<ReturnType<typeof linkMailbox>>;

async function sentState(emailAccountId: string) {
  const row = await prisma.imapConnection.findUnique({
    where: { emailAccountId },
    select: { syncState: true },
  });
  return (row?.syncState as { folders?: Record<string, unknown> } | null)
    ?.folders?.Sent;
}

function sentSearches(server: FakeMailServer) {
  return server.folderCommands.filter(
    (c) => c.command === "SEARCH" && c.folder === "Sent",
  ).length;
}

function message(subject: string) {
  counter += 1;
  return rawMessage({
    subject,
    messageId: `<imapsync-${counter}@example.test>`,
    from: SENDER,
    date: new Date().toUTCString(),
  });
}

function run(box: Box, options: { deferRules?: boolean } = {}) {
  return runImapSync({
    emailAccountId: box.id,
    logger,
    network: networkFor(box.server),
    ...options,
  });
}

async function linkMailbox({
  withRule,
  name = "one",
}: {
  withRule: boolean;
  name?: string;
}) {
  const server = await startFakeMailServer({
    folders: [
      { name: "INBOX" },
      { name: "Sent", attributes: ["\\Sent"] },
      { name: "Drafts", attributes: ["\\Drafts"] },
      { name: "Archive", attributes: ["\\Archive"] },
    ],
  });
  servers.push(server);
  const { emailAccountId } = await saveImapMailbox({
    userId: USER,
    email: `${name}-imapsync@example.invalid`,
    settings: settingsFor(server),
  });
  if (withRule) {
    await prisma.rule.create({
      data: {
        name: "Archive one sender",
        from: "sender@example.test",
        emailAccountId,
        actions: {
          create: { type: ActionType.ARCHIVE },
        },
      },
    });
  }
  return { id: emailAccountId, server };
}

async function cleanup() {
  // The queue is global, so rows another test left behind would change it.
  await prisma.imapConnection.deleteMany();
  await prisma.user.deleteMany({ where: { id: USER } });
}
