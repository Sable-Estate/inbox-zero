import { createHash } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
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

import prisma from "@/utils/prisma";
import { retireConnection, retirePerson } from "@/utils/engine/identity";
import { runEngineSync } from "@/utils/engine/run";
import { cancelHeldLetters } from "@/utils/workflows/runner/held-letters";
import { findScheduledEmail } from "@/utils/scheduled-email/service";

vi.setConfig({ testTimeout: 60_000 });

const suffix = Math.random().toString(36).slice(2, 8);
const users: string[] = [];
const people: string[] = [];
let seq = 0;

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "Letters in their Undo time when a person's link to the engine ends",
  () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });
    afterAll(async () => {
      await prisma.user.deleteMany({ where: { id: { in: users } } });
      await prisma.engineOutbox.deleteMany({
        where: { personId: { in: people } },
      });
      await prisma.engineConnection.deleteMany({
        where: { personId: { in: people } },
      });
      await prisma.enginePerson.deleteMany({ where: { id: { in: people } } });
    });

    it("cancels the held letters of a retired person and keeps another person's", async () => {
      const a = await seed();
      const b = await seed();

      await retirePerson(a.personId);

      expect(await statusOf(a)).toBe("CANCELLED");
      expect(await statusOf(b)).toBe("PENDING");
    });

    it("cancels a letter of a retired connection and keeps another person's", async () => {
      const a = await seed();
      const b = await seed();

      await retireConnection(a.connectionId);

      expect(await statusOf(a)).toBe("CANCELLED");
      expect(await statusOf(b)).toBe("PENDING");
    });

    it("keeps the letter when the retired connection is not the mail link", async () => {
      const a = await seed();
      await prisma.engineConnection.update({
        where: { id: a.connectionId },
        data: { source: "raven_drive" },
      });

      await retireConnection(a.connectionId);

      expect(await statusOf(a)).toBe("PENDING");
      const row = await prisma.engineConnection.findUnique({
        where: { id: a.connectionId },
      });
      expect(row?.retiredAt).not.toBeNull();
    });

    it("never throws when a letter's mailbox no longer exists", async () => {
      const a = await seed();
      const b = await seed();
      await prisma.emailAccount.delete({ where: { id: a.emailAccountId } });

      await expect(cancelHeldLetters({ personId: a.personId })).resolves.toBe(
        0,
      );
      await expect(retireConnection(a.connectionId)).resolves.toBe(0);
      expect(await statusOf(b)).toBe("PENDING");
    });

    it("counts each letter that could not be taken back and never throws", async () => {
      const a = await seed();
      await addLetterRun(a);
      vi.spyOn(prisma.scheduledEmail, "updateMany").mockRejectedValue(
        new Error("made-up failure"),
      );

      await expect(cancelHeldLetters({ personId: a.personId })).resolves.toBe(
        2,
      );
      await expect(retirePerson(a.personId)).resolves.toBe(2);
    });

    it("counts open runs that cannot be read as one", async () => {
      const a = await seed();
      vi.spyOn(prisma.workflowRun, "findMany").mockRejectedValue(
        new Error("made-up failure"),
      );

      await expect(cancelHeldLetters({ personId: a.personId })).resolves.toBe(
        1,
      );
    });

    it("counts a sending run whose state cannot be read as failed", async () => {
      const a = await seed();
      await prisma.workflowRun.create({
        data: {
          personId: a.personId,
          userId: a.userId,
          workflowId: "wf-unreadable",
          runKey: `unreadable-${suffix}`,
          state: { phase: "sending", ctx: "made-up" },
          nextTryAt: new Date(),
        },
      });

      await expect(cancelHeldLetters({ personId: a.personId })).resolves.toBe(
        1,
      );
    });

    it("does not count a letter that has left", async () => {
      const a = await seed();
      await prisma.scheduledEmail.updateMany({
        where: { emailAccountId: a.emailAccountId },
        data: { status: "SENT", heldForUndo: false },
      });

      await expect(cancelHeldLetters({ personId: a.personId })).resolves.toBe(
        0,
      );
      expect(await statusOf(a)).toBe("SENT");
    });

    it("takes back a letter that has 1,000 newer runs in front of it", async () => {
      const a = await seed();
      const other = await seed();
      await prisma.workflowRun.createMany({
        data: Array.from({ length: 1000 }, (_, i) => ({
          personId: a.personId,
          userId: other.userId,
          workflowId: "wf-other",
          runKey: `busy-${i}-${suffix}`,
          engineRunId: `busy-run-${i}-${suffix}`,
          state: { phase: "starting" },
          createdAt: new Date(Date.now() + 60_000 + i),
          nextTryAt: new Date(Date.now() + 10_000),
        })),
      });

      await expect(cancelHeldLetters({ personId: a.personId })).resolves.toBe(
        0,
      );

      expect(await statusOf(a)).toBe("CANCELLED");
    });

    it("marks a connection signed out only when its letters were taken back, else tries again at the next pass", async () => {
      const a = await seed();
      const mailbox = await prisma.emailAccount.findUniqueOrThrow({
        where: { id: a.emailAccountId },
        select: { account: { select: { id: true, providerAccountId: true } } },
      });
      await prisma.account.update({
        where: { id: mailbox.account.id },
        data: { disconnectedAt: new Date() },
      });
      await prisma.enginePerson.update({
        where: { id: a.personId },
        data: { orgId: `private-${a.personId}` },
      });
      await prisma.engineConnection.update({
        where: { id: a.connectionId },
        data: {
          accountHash: createHash("sha256")
            .update(`mail:${mailbox.account.providerAccountId}`)
            .digest("hex"),
        },
      });
      const failing = vi
        .spyOn(prisma.scheduledEmail, "updateMany")
        .mockRejectedValue(new Error("made-up failure"));

      const first = await runEngineSync(new Date());
      expect(first).toMatchObject({ engine: "on" });
      expect(first.engine === "on" && first.failed).toBeGreaterThanOrEqual(1);
      const after = () =>
        prisma.engineConnection.findUniqueOrThrow({
          where: { id: a.connectionId },
        });
      expect((await after()).signedOut).toBe(false);

      failing.mockRestore();
      await runEngineSync(new Date());
      expect((await after()).signedOut).toBe(true);
      expect(await statusOf(a)).toBe("CANCELLED");
    });

    it("retires every connection of a pass although letters cannot be taken back", async () => {
      const gone = [await seed(), await seed(), await seed()];
      for (const p of gone) {
        await prisma.emailAccount.delete({ where: { id: p.emailAccountId } });
      }

      const summary = await runEngineSync(new Date());

      expect(summary).toMatchObject({ engine: "on", failed: 0 });
      expect(summary.engine === "on" && summary.retired).toBeGreaterThanOrEqual(
        3,
      );
      const rows = await prisma.engineConnection.findMany({
        where: { id: { in: gone.map((p) => p.connectionId) } },
      });
      expect(rows.every((r) => r.retiredAt)).toBe(true);
    });
  },
);

type Seeded = Awaited<ReturnType<typeof seed>>;

async function statusOf(p: Seeded) {
  return (await findScheduledEmail(p.emailAccountId, p.letterId))?.status;
}

// A person with one mailbox and an open run whose letter is held for undo.
async function seed() {
  seq += 1;
  const email = `wfretire-${seq}-${suffix}@example.com`;
  const user = await prisma.user.create({ data: { email } });
  users.push(user.id);
  const account = await prisma.account.create({
    data: {
      userId: user.id,
      provider: "google",
      providerAccountId: `provider-${email}`,
      type: "oauth",
    },
  });
  const emailAccount = await prisma.emailAccount.create({
    data: { accountId: account.id, email, userId: user.id },
  });
  const personId = `retire-person-${seq}-${suffix}`;
  people.push(personId);
  await prisma.enginePerson.create({
    data: { id: personId, userId: user.id, orgId: "org1" },
  });
  const connectionId = `retire-conn-${seq}-${suffix}`;
  await prisma.engineConnection.create({
    data: {
      id: connectionId,
      personId,
      source: "gmail",
      sourceRowId: emailAccount.id,
      accountHash: "h",
      epoch: "e",
      nextFullListAt: new Date(),
    },
  });
  const letterId = await addLetterRun({
    personId,
    userId: user.id,
    emailAccountId: emailAccount.id,
  });
  return {
    personId,
    userId: user.id,
    connectionId,
    emailAccountId: emailAccount.id,
    letterId,
  };
}

// One more open run with a letter held for undo, for a seeded person.
async function addLetterRun(p: {
  personId: string;
  userId: string;
  emailAccountId: string;
}) {
  seq += 1;
  const letterId = `00000000-0000-4000-8000-00000000${String(seq).padStart(4, "0")}`;
  await prisma.workflowRun.create({
    data: {
      personId: p.personId,
      userId: p.userId,
      workflowId: "wf1",
      runKey: `k-${seq}-${suffix}`,
      engineRunId: `run-${seq}-${suffix}`,
      state: {
        phase: "sending",
        ctx: {
          steps: [],
          outgoingHash: null,
          trigger: null,
          items: [],
          texts: {},
          draft: null,
          cursor: 0,
          reports: [],
          started: [],
          modelCalls: 0,
          letters: 0,
          answered: [],
        },
        send: {
          stepId: "s1",
          id: letterId,
          letter: {
            kind: "send",
            emailAccountId: p.emailAccountId,
            provider: "google",
            threadId: null,
            messageIds: [],
            recipients: [],
            email: {
              to: "x@example.com",
              subject: "S",
              messageHtml: "<p>x</p>",
            },
            conversationKey: null,
          },
          stage: "held",
          waitUntil: new Date(Date.now() + 10_000).toISOString(),
        },
      },
      nextTryAt: new Date(Date.now() + 10_000),
    },
  });
  await prisma.scheduledEmail.create({
    data: {
      emailAccountId: p.emailAccountId,
      clientMutationId: letterId,
      payloadHash: "h",
      payload: { to: "x@example.com" },
      sendAt: new Date(Date.now() + 10_000),
      heldForUndo: true,
    },
  });
  return letterId;
}
