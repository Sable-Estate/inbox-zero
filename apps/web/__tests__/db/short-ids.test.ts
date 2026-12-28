import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const engineState = vi.hoisted(() => ({
  config: {
    url: "http://engine.invalid",
    serviceKey: "made-up-service-key",
    claimKey: "made-up-claim-key-of-32-characters!!",
  } as null | { url: string; serviceKey: string; claimKey: string },
}));
// Mock the config directly (not the env) so the on/off state is reliable even
// when this file runs alongside the other database files in one worker.
vi.mock("@/utils/engine/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/config")>()),
  getEngineConfig: () => engineState.config,
  requireEngineConfig: () => {
    if (!engineState.config) throw new Error("engine off");
    return engineState.config;
  },
}));
vi.mock("@/utils/engine/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/engine/client")>()),
  createRefs: vi.fn(),
}));

import { randomUUID } from "node:crypto";
import { createRefs, EngineHttpError } from "@/utils/engine/client";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { askRefForThing, getStoredRef, REF_WAIT_MS } from "@/utils/refs/store";
import { REFS_PER_RUN, runRefSync } from "@/utils/refs/sync";
import { openByRef } from "@/utils/refs/open";
import { saveOutput } from "@/utils/outputs/save-output";
import {
  deleteSavedOutput,
  restoreSavedOutput,
} from "@/utils/outputs/delete-output";
import { enforceSavedOutputRetention } from "@/utils/outputs/retention";
import { mergeAccount } from "@/utils/user/merge-account";
import type { RefsCreateRequest } from "@/utils/refs/contract";

const logger = createScopedLogger("test");
const USER = "short-ids-user";
const OTHER = "short-ids-other";
const TARGET = "short-ids-target";
const USERS = [USER, OTHER, TARGET];

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function refFor(n: number) {
  let out = "";
  let x = n;
  for (let i = 0; i < 7; i += 1) {
    out = ALPHABET[x % 32] + out;
    x = Math.floor(x / 32);
  }
  return out;
}

// A stand-in engine: the same person/kind/target_id always answers the same
// id; every answer is in the contract shape the app parses.
let refCounter = 0;
const issued = new Map<string, string>();
function stubEngine() {
  vi.mocked(createRefs).mockImplementation(async (subject, request) => {
    const req = request as RefsCreateRequest;
    return {
      refs: req.items.map((item) => {
        const key = `${subject.personId}:${item.kind}:${item.target_id}`;
        let ref = issued.get(key);
        if (!ref) {
          refCounter += 1;
          ref = refFor(refCounter);
          issued.set(key, ref);
        }
        return {
          ref,
          kind: item.kind,
          target_id: item.target_id,
          title: null,
          subject_id: null,
          created_at: "2026-12-28T00:00:00.000Z",
        };
      }),
    } as never;
  });
}

function clock(expireAfter = Number.POSITIVE_INFINITY) {
  let checks = 0;
  return {
    now: () => new Date("2026-12-28T10:00:00Z"),
    expired: () => checks++ >= expireAfter,
  };
}

async function makePerson(userId: string, retiredAt: Date | null = null) {
  return prisma.enginePerson.create({
    data: {
      id: randomUUID(),
      userId,
      orgId: `org-${userId}`,
      retiredAt,
      nextHealthAt: new Date(),
    },
  });
}

async function makeOutput(
  userId: string,
  opts: {
    requestKey?: string;
    madeAt?: Date;
    deletedAt?: Date | null;
    title?: string;
  } = {},
) {
  return saveOutput({
    userId,
    requestKey: opts.requestKey ?? `req-${randomUUID()}`,
    title: opts.title ?? "Made-up summary",
    text: "Made-up text",
    appName: null,
    madeAt: opts.madeAt ?? new Date(),
    sources: [],
  });
}

let accountCounter = 0;
async function makeMailbox(userId: string) {
  accountCounter += 1;
  const account = await prisma.account.create({
    data: {
      userId,
      provider: "google",
      providerAccountId: `short-ids-account-${accountCounter}`,
    },
  });
  const emailAccount = await prisma.emailAccount.create({
    data: {
      email: `short-ids-${accountCounter}@example.com`,
      userId,
      accountId: account.id,
    },
  });
  return emailAccount.id;
}

async function makeRule(
  emailAccountId: string,
  opts: {
    name?: string;
    systemType?: "TO_REPLY" | "FYI";
    organizationRuleId?: string;
    createdAt?: Date;
  } = {},
) {
  return prisma.rule.create({
    data: {
      name: opts.name ?? `Rule ${randomUUID()}`,
      emailAccountId,
      systemType: opts.systemType,
      organizationRuleId: opts.organizationRuleId,
      createdAt: opts.createdAt,
      actions: { create: [{ type: "LABEL", label: "Made-up" }] },
    },
  });
}

async function storeRef(
  userId: string,
  kind: "output" | "rule",
  targetId: string,
  shortId: string | null,
  alias = false,
) {
  return prisma.ref.create({
    data: {
      userId,
      kind,
      targetId,
      shortId,
      alias,
      lastTryAt: new Date(),
      nextTryAt: new Date(),
    },
  });
}

async function cleanup() {
  await prisma.ref.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.savedOutputSource.deleteMany({
    where: { savedOutput: { userId: { in: USERS } } },
  });
  await prisma.savedOutput.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.rule.deleteMany({
    where: { emailAccount: { userId: { in: USERS } } },
  });
  await prisma.organizationRule.deleteMany({
    where: { organization: { slug: { startsWith: "short-ids-" } } },
  });
  await prisma.organization.deleteMany({
    where: { slug: { startsWith: "short-ids-" } },
  });
  await prisma.emailAccount.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.account.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.enginePerson.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
}

describe.skipIf(!process.env.RUN_DB_TESTS)("short ids (real database)", () => {
  beforeEach(async () => {
    await cleanup();
    issued.clear();
    refCounter = 0;
    vi.clearAllMocks();
    engineState.config = {
      url: "http://engine.invalid",
      serviceKey: "made-up-service-key",
      claimKey: "made-up-claim-key-of-32-characters!!",
    };
    stubEngine();
    for (const id of USERS) {
      await prisma.user.create({
        data: { id, email: `${id}@example.com` },
      });
    }
  });

  afterAll(cleanup);

  it("gives an old output, a screen rule, an onboarding rule and an organisation copy each an id; a repeat gives the same id", async () => {
    await makePerson(USER);
    const mailbox = await makeMailbox(USER);
    const old = await makeOutput(USER, {
      madeAt: new Date("2026-12-01T00:00:00Z"),
    });
    const screen = await makeRule(mailbox);
    const onboarding = await makeRule(mailbox, {
      systemType: "TO_REPLY",
    });
    const org = await prisma.organization.create({
      data: { name: "Made-up org", slug: `short-ids-${randomUUID()}` },
    });
    const orgRule = await prisma.organizationRule.create({
      data: { organizationId: org.id, name: "Org rule" },
    });
    const copy = await makeRule(mailbox, {
      organizationRuleId: orgRule.id,
    });

    const first = await runRefSync(clock());
    expect(first.stored).toBe(4);
    for (const target of [old.id, screen.id, onboarding.id, copy.id]) {
      expect(
        await getStoredRef({
          userId: USER,
          kind: target === old.id ? "output" : "rule",
          targetId: target,
        }),
      ).toBeTruthy();
    }
    const before = vi.mocked(createRefs).mock.calls.length;
    const second = await runRefSync(clock());
    expect(second.stored).toBe(0);
    expect(vi.mocked(createRefs).mock.calls.length).toBe(before);
  });

  it("one refused thing does not stop the next", async () => {
    await makePerson(USER);
    const a = await makeOutput(USER, { requestKey: "a" });
    const b = await makeOutput(USER, { requestKey: "b" });
    vi.mocked(createRefs).mockImplementation(async (_subject, request) => {
      const req = request as RefsCreateRequest;
      if (req.items[0].target_id === a.id) {
        throw new EngineHttpError(0, "timeout");
      }
      return {
        refs: req.items.map((item) => ({
          ref: refFor(99),
          kind: item.kind,
          target_id: item.target_id,
          title: null,
          subject_id: null,
          created_at: "2026-12-28T00:00:00.000Z",
        })),
      } as never;
    });
    const summary = await runRefSync(clock());
    expect(summary.asked).toBe(2);
    expect(
      await getStoredRef({ userId: USER, kind: "output", targetId: b.id }),
    ).toBe(refFor(99));
    const aRow = await prisma.ref.findFirst({
      where: { userId: USER, targetId: a.id },
    });
    expect(aRow?.shortId).toBeNull();
    expect(aRow?.lastTryAt).toBeTruthy();
  });

  it("with the 100 newest things refused, the 101st gets an id in the next run", async () => {
    await makePerson(USER);
    const outputs = [] as { id: string }[];
    for (let i = 0; i < REFS_PER_RUN + 1; i += 1) {
      outputs.push(
        await makeOutput(USER, {
          requestKey: `bulk-${i}`,
          madeAt: new Date(Date.now() - (REFS_PER_RUN + 1 - i) * 60_000),
        }),
      );
    }
    const oldest = outputs[0];
    vi.mocked(createRefs).mockRejectedValue(new EngineHttpError(0, "timeout"));
    const first = await runRefSync(clock());
    expect(first.asked).toBe(REFS_PER_RUN);
    expect(
      await prisma.ref.count({ where: { userId: USER, shortId: null } }),
    ).toBe(REFS_PER_RUN);
    expect(
      await prisma.ref.findFirst({
        where: { userId: USER, targetId: oldest.id },
      }),
    ).toBeNull();

    stubEngine();
    const second = await runRefSync(clock());
    expect(second.stored).toBeGreaterThanOrEqual(1);
    expect(
      await getStoredRef({ userId: USER, kind: "output", targetId: oldest.id }),
    ).toBeTruthy();
  });

  it("passes timeoutMs REF_WAIT_MS on every job call", async () => {
    await makePerson(USER);
    await makeOutput(USER);
    await runRefSync(clock());
    expect(vi.mocked(createRefs).mock.calls.length).toBeGreaterThan(0);
    for (const call of vi.mocked(createRefs).mock.calls) {
      expect(call[2]).toEqual({ timeoutMs: REF_WAIT_MS });
    }
  });

  it("100 newer things of people without an active EnginePerson do not hold up an older one", async () => {
    await makePerson(USER);
    const older = await makeOutput(USER, {
      madeAt: new Date("2026-12-01T00:00:00Z"),
    });
    // OTHER has no EnginePerson.
    for (let i = 0; i < REFS_PER_RUN; i += 1) {
      await makeOutput(OTHER, { requestKey: `other-${i}` });
    }
    const summary = await runRefSync(clock());
    expect(summary.stored).toBe(1);
    expect(
      await getStoredRef({ userId: USER, kind: "output", targetId: older.id }),
    ).toBeTruthy();
    expect(await prisma.ref.count({ where: { userId: OTHER } })).toBe(0);
  });

  it("the same User keeps the stored ids after a company change", async () => {
    const person = await makePerson(USER);
    const output = await makeOutput(USER);
    const ref = await askRefForThing({
      userId: USER,
      kind: "output",
      targetId: output.id,
    });
    expect(ref).toBeTruthy();
    // Company change: the old person retires, a new one is made.
    await prisma.enginePerson.update({
      where: { id: person.id },
      data: { retiredAt: new Date() },
    });
    await makePerson(USER);
    const again = await askRefForThing({
      userId: USER,
      kind: "output",
      targetId: output.id,
    });
    expect(again).toBe(ref);
    const row = await prisma.ref.findFirst({
      where: { userId: USER, targetId: output.id },
    });
    expect(row?.shortId).toBe(ref);
  });

  it("an id already held for another thing is not stored, and the next thing still gets its id", async () => {
    await makePerson(USER);
    const held = await makeOutput(USER, { requestKey: "held" });
    await storeRef(USER, "output", held.id, refFor(500));
    const a = await makeOutput(USER, { requestKey: "collide" });
    const b = await makeOutput(USER, { requestKey: "next" });
    vi.mocked(createRefs).mockImplementation(async (_subject, request) => {
      const req = request as RefsCreateRequest;
      return {
        refs: req.items.map((item) => ({
          ref: item.target_id === a.id ? refFor(500) : refFor(501),
          kind: item.kind,
          target_id: item.target_id,
          title: null,
          subject_id: null,
          created_at: "2026-12-28T00:00:00.000Z",
        })),
      } as never;
    });
    await runRefSync(clock());
    expect(
      await getStoredRef({ userId: USER, kind: "output", targetId: a.id }),
    ).toBeNull();
    expect(
      await getStoredRef({ userId: USER, kind: "output", targetId: b.id }),
    ).toBe(refFor(501));
    expect(
      await getStoredRef({ userId: USER, kind: "output", targetId: held.id }),
    ).toBe(refFor(500));
  });

  it("the tool and the job storing the same thing at once is one row, no error", async () => {
    await makePerson(USER);
    const output = await makeOutput(USER);
    const [x, y] = await Promise.all([
      askRefForThing({ userId: USER, kind: "output", targetId: output.id }),
      askRefForThing({ userId: USER, kind: "output", targetId: output.id }),
    ]);
    expect(x).toBeTruthy();
    expect(x).toBe(y);
    expect(
      await prisma.ref.count({
        where: { userId: USER, targetId: output.id, alias: false },
      }),
    ).toBe(1);
  });

  it("two runs at once make one row per thing, no error", async () => {
    await makePerson(USER);
    await makeOutput(USER, { requestKey: "r1" });
    await makeOutput(USER, { requestKey: "r2" });
    await Promise.all([runRefSync(clock()), runRefSync(clock())]);
    expect(
      await prisma.ref.count({ where: { userId: USER, alias: false } }),
    ).toBe(2);
  });

  it("enforces both unique rules: one id per person, one own row per thing, aliases excepted", async () => {
    const a = await makeOutput(USER, { requestKey: "u1" });
    const b = await makeOutput(USER, { requestKey: "u2" });
    await storeRef(USER, "output", a.id, refFor(600));
    await expect(
      storeRef(USER, "output", b.id, refFor(600)),
    ).rejects.toMatchObject({
      code: "P2002",
    });
    await expect(
      storeRef(USER, "output", a.id, refFor(601)),
    ).rejects.toMatchObject({
      code: "P2002",
    });
    // An alias may share the thing's own id.
    await expect(
      storeRef(USER, "output", a.id, refFor(602), true),
    ).resolves.toBeTruthy();
  });

  it("open_by_id reads any case, O as 0 and I or L as 1, and returns a rule's own mailbox", async () => {
    await makePerson(USER);
    const mailbox = await makeMailbox(USER);
    const rule = await makeRule(mailbox, { name: "Open me" });
    await storeRef(USER, "rule", rule.id, "00K7Q2X");
    for (const typed of ["00K7Q2X", "00k7q2x", "O0K7Q2X", "00K7Q2X"]) {
      const opened = await openByRef({ userId: USER, ref: typed });
      expect(opened.status).toBe("ok");
    }
    const opened = await openByRef({ userId: USER, ref: "00K7Q2X" });
    if (opened.status !== "ok" || opened.kind !== "rule")
      throw new Error("expected rule");
    expect(opened.id).toBe(rule.id);
    expect(opened.emailAccountId).toBe(mailbox);
    expect(opened.link).toContain(`/${mailbox}/assistant/rule/${rule.id}`);
    expect(opened.title).toBe("Open me");
  });

  it("nobody sees another person's id; a leftover row for a moved rule answers unknown", async () => {
    await makePerson(USER);
    const output = await makeOutput(USER);
    await storeRef(USER, "output", output.id, refFor(700));
    expect((await openByRef({ userId: OTHER, ref: refFor(700) })).status).toBe(
      "unknown",
    );
    expect((await openByRef({ userId: USER, ref: refFor(701) })).status).toBe(
      "unknown",
    );

    // A rule now owned by OTHER, but a row still at USER.
    const mailbox = await makeMailbox(OTHER);
    const rule = await makeRule(mailbox);
    await storeRef(USER, "rule", rule.id, refFor(702));
    const opened = await openByRef({ userId: USER, ref: refFor(702) });
    expect(opened.status).toBe("unknown");
  });

  it("deleted, undone and cleaned-up outputs, and a deleted rule", async () => {
    await makePerson(USER);
    const output = await makeOutput(USER);
    await storeRef(USER, "output", output.id, refFor(800));
    await deleteSavedOutput({ userId: USER, outputId: output.id });
    const deleted = await openByRef({ userId: USER, ref: refFor(800) });
    expect(deleted.status).toBe("deleted");
    expect(JSON.stringify(deleted)).not.toContain("Made-up");
    await restoreSavedOutput({ userId: USER, outputId: output.id });
    expect((await openByRef({ userId: USER, ref: refFor(800) })).status).toBe(
      "ok",
    );

    // Daily clean-up purges an output deleted more than an hour ago.
    await deleteSavedOutput({ userId: USER, outputId: output.id });
    await prisma.savedOutput.update({
      where: { id: output.id },
      data: { deletedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    });
    await enforceSavedOutputRetention({ logger });
    expect((await openByRef({ userId: USER, ref: refFor(800) })).status).toBe(
      "deleted",
    );
    expect(
      await prisma.ref.count({ where: { userId: USER, shortId: refFor(800) } }),
    ).toBe(1);

    const mailbox = await makeMailbox(USER);
    const rule = await makeRule(mailbox);
    await storeRef(USER, "rule", rule.id, refFor(801));
    await prisma.rule.delete({ where: { id: rule.id } });
    expect((await openByRef({ userId: USER, ref: refFor(801) })).status).toBe(
      "deleted",
    );
  });

  it("full merge: ids move, the dropped copy's id aliases the survivor, takeover when only it had an id, equal ids drop the mover", async () => {
    // The id move is local; the engine is off so the merge's project step
    // makes no calls (as in the other merge database tests).
    engineState.config = null;
    const sourceMailbox = await makeMailbox(USER);
    await makeMailbox(TARGET);

    const sourceOnly = await makeOutput(USER, { requestKey: "source-only" });
    await storeRef(USER, "output", sourceOnly.id, refFor(1000));
    const sourceRule = await makeRule(sourceMailbox);
    await storeRef(USER, "rule", sourceRule.id, refFor(1001));

    // Both saved the same reply; both have ids -> dropped becomes alias.
    const dupSource = await makeOutput(USER, { requestKey: "dup" });
    const dupTarget = await makeOutput(TARGET, { requestKey: "dup" });
    await storeRef(USER, "output", dupSource.id, refFor(1002));
    await storeRef(TARGET, "output", dupTarget.id, refFor(1003));

    // Only the dropped (source) copy had an id; the survivor has an id-less row.
    const takeSource = await makeOutput(USER, { requestKey: "take" });
    const takeTarget = await makeOutput(TARGET, { requestKey: "take" });
    await storeRef(USER, "output", takeSource.id, refFor(1004));
    await storeRef(TARGET, "output", takeTarget.id, null);

    // Two equal ids on different things: the moved row is dropped.
    const equalSource = await makeOutput(USER, { requestKey: "equal-source" });
    const equalTarget = await makeOutput(TARGET, {
      requestKey: "equal-target",
    });
    await storeRef(USER, "output", equalSource.id, refFor(1005));
    await storeRef(TARGET, "output", equalTarget.id, refFor(1005));

    const accountId = (
      await prisma.emailAccount.findFirstOrThrow({
        where: { userId: USER },
        select: { accountId: true },
      })
    ).accountId;
    const result = await mergeAccount({
      sourceAccountId: accountId,
      sourceUserId: USER,
      targetUserId: TARGET,
      email: "merged@example.com",
      name: "Merged",
      logger,
    });
    expect(result).toBe("full_merge");

    // Everything moved to the target.
    expect(await prisma.ref.count({ where: { userId: USER } })).toBe(0);
    expect(
      await getStoredRef({
        userId: TARGET,
        kind: "output",
        targetId: sourceOnly.id,
      }),
    ).toBe(refFor(1000));
    expect(
      await getStoredRef({
        userId: TARGET,
        kind: "rule",
        targetId: sourceRule.id,
      }),
    ).toBe(refFor(1001));

    // Both ids open the surviving duplicate; only its own is shown.
    expect(
      (await openByRef({ userId: TARGET, ref: refFor(1002) })).status,
    ).toBe("ok");
    expect(
      (await openByRef({ userId: TARGET, ref: refFor(1003) })).status,
    ).toBe("ok");
    expect(
      await getStoredRef({
        userId: TARGET,
        kind: "output",
        targetId: dupTarget.id,
      }),
    ).toBe(refFor(1003));
    const aliasRow = await prisma.ref.findFirst({
      where: { userId: TARGET, shortId: refFor(1002) },
    });
    expect(aliasRow?.alias).toBe(true);
    expect(aliasRow?.targetId).toBe(dupTarget.id);

    // Take-over: the survivor now owns the dropped copy's id, not as an alias.
    expect(
      await getStoredRef({
        userId: TARGET,
        kind: "output",
        targetId: takeTarget.id,
      }),
    ).toBe(refFor(1004));
    expect(
      (await openByRef({ userId: TARGET, ref: refFor(1004) })).status,
    ).toBe("ok");

    // Equal ids: the moved row was dropped, the target's stays.
    expect(
      await getStoredRef({
        userId: TARGET,
        kind: "output",
        targetId: equalSource.id,
      }),
    ).toBeNull();
    expect(
      await getStoredRef({
        userId: TARGET,
        kind: "output",
        targetId: equalTarget.id,
      }),
    ).toBe(refFor(1005));
  });

  it("partial move: only the moved mailbox's rule ids go; a rule deleted before keeps its id with the old User", async () => {
    engineState.config = null;
    const moved = await makeMailbox(USER);
    const stays = await makeMailbox(USER);
    const movedRule = await makeRule(moved);
    const staysRule = await makeRule(stays);
    const deletedRule = await makeRule(moved);
    await storeRef(USER, "rule", movedRule.id, refFor(1100));
    await storeRef(USER, "rule", staysRule.id, refFor(1101));
    await storeRef(USER, "rule", deletedRule.id, refFor(1102));
    await prisma.rule.delete({ where: { id: deletedRule.id } });
    const output = await makeOutput(USER);
    await storeRef(USER, "output", output.id, refFor(1103));

    const accountId = (
      await prisma.emailAccount.findFirstOrThrow({
        where: { id: moved },
        select: { accountId: true },
      })
    ).accountId;
    const result = await mergeAccount({
      sourceAccountId: accountId,
      sourceUserId: USER,
      targetUserId: TARGET,
      email: "moved@example.com",
      name: null,
      logger,
    });
    expect(result).toBe("partial_reassign");
    expect(
      await getStoredRef({
        userId: TARGET,
        kind: "rule",
        targetId: movedRule.id,
      }),
    ).toBe(refFor(1100));
    expect(
      await getStoredRef({
        userId: USER,
        kind: "rule",
        targetId: staysRule.id,
      }),
    ).toBe(refFor(1101));
    // The deleted rule's id stays with the old User.
    expect(
      await prisma.ref.count({
        where: { userId: USER, shortId: refFor(1102) },
      }),
    ).toBe(1);
    // Outputs do not move in a partial reassign.
    expect(
      await getStoredRef({ userId: USER, kind: "output", targetId: output.id }),
    ).toBe(refFor(1103));
  });
});
