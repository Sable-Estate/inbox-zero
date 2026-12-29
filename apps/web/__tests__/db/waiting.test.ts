import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import {
  finishWaitingAction,
  undoFinishWaitingAction,
} from "@/utils/actions/waiting";

const user = "waiting-db-user";
const sentAt = new Date("2026-12-20T10:00:00Z");
const followedUp = new Date("2026-12-23T00:00:00Z");

const { getThread } = vi.hoisted(() => ({ getThread: vi.fn() }));

vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "waiting-db-user", email: "waiting-me@example.com" },
  })),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({ getThread })),
}));

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "waiting actions (real database)",
  () => {
    let emailAccountId: string;

    beforeEach(async () => {
      vi.restoreAllMocks();
      await cleanUp();
      await prisma.user.create({
        data: { id: user, email: "waiting-me@example.com" },
      });
      const account = await prisma.account.create({
        data: {
          id: "waiting-db-account",
          userId: user,
          provider: "google",
          providerAccountId: "waiting-db-account",
          emailAccount: {
            create: { userId: user, email: "waiting-me@example.com" },
          },
        },
        include: { emailAccount: { select: { id: true } } },
      });
      emailAccountId = account.emailAccount!.id;
      getThread.mockResolvedValue({
        id: "t1",
        messages: [
          {
            id: "m2",
            threadId: "t1",
            internalDate: String(sentAt.getTime()),
            labelIds: ["SENT"],
            headers: {
              from: "waiting-me@example.com",
              to: "sam@example.com",
              subject: "Plan",
            },
          },
        ],
      });
    });

    afterAll(cleanUp);

    it("lists only what it closed when an answer closed one meanwhile", async () => {
      await track("m1", { followUpAppliedAt: null });
      await track("m2", { followUpAppliedAt: null });

      const read = prisma.threadTracker.findMany.bind(prisma.threadTracker);
      vi.spyOn(prisma.threadTracker, "findMany").mockImplementationOnce(((
        args: never,
      ) =>
        Promise.resolve(read(args)).then(async (rows) => {
          await prisma.threadTracker.update({
            where: {
              emailAccountId_threadId_messageId: {
                emailAccountId,
                threadId: "t1",
                messageId: "m1",
              },
            },
            data: { resolved: true },
          });
          return rows;
        })) as never);

      const result = await finishWaitingAction(emailAccountId, {
        threadId: "t1",
      });
      const changes = result?.data?.changes ?? [];
      expect(changes).toHaveLength(1);
      expect(await stateOf("m2")).toMatchObject({ resolved: true });
      expect(changes[0].id).toBe((await trackerId("m2")) as string);

      // Undo opens only the entry Done closed; the other stays closed.
      const undone = await undoFinishWaitingAction(emailAccountId, {
        threadId: "t1",
        messageId: "m2",
        changes,
      });
      expect(undone?.serverError).toBeUndefined();
      expect(await stateOf("m1")).toMatchObject({ resolved: true });
      expect(await stateOf("m2")).toMatchObject({ resolved: false });
    });

    it("two tabs pressing Done together change each entry once", async () => {
      await track("m1", { followUpAppliedAt: null });
      await track("m2", { followUpAppliedAt: followedUp });

      const results = await Promise.all([
        finishWaitingAction(emailAccountId, { threadId: "t1" }),
        finishWaitingAction(emailAccountId, { threadId: "t1" }),
      ]);
      const listed = results.flatMap((result) => result?.data?.changes ?? []);
      expect(listed.map((change) => change.id).sort()).toEqual(
        [await trackerId("m1"), await trackerId("m2")].sort(),
      );
      expect(await stateOf("m1")).toMatchObject({ resolved: true });
      expect(await stateOf("m2")).toMatchObject({
        resolved: true,
        followUpAppliedAt: followedUp,
      });
    });

    it("undo writes nothing when an entry can't be restored and isn't open", async () => {
      await track("m1", { resolved: true, followUpAppliedAt: followedUp });
      await track("m2", { resolved: true, followUpAppliedAt: null });
      const changes = [
        {
          id: (await trackerId("m1")) as string,
          followUpAppliedAt: followedUp.toISOString(),
        },
        { id: (await trackerId("m2")) as string, followUpAppliedAt: null },
      ];
      // The second entry is gone since.
      await prisma.threadTracker.deleteMany({
        where: { emailAccountId, threadId: "t1", messageId: "m2" },
      });

      const result = await undoFinishWaitingAction(emailAccountId, {
        threadId: "t1",
        messageId: "m2",
        changes,
      });

      expect(result?.serverError).toBe("This could not be undone any more.");
      expect(await stateOf("m1")).toMatchObject({
        resolved: true,
        followUpAppliedAt: followedUp,
      });
    });

    it("undo is done when some entries are restored and the others are open already", async () => {
      await track("m1", { resolved: true, followUpAppliedAt: followedUp });
      await track("m2", { resolved: true, followUpAppliedAt: null });
      // The second entry was opened elsewhere since.
      await prisma.threadTracker.update({
        where: {
          emailAccountId_threadId_messageId: {
            emailAccountId,
            threadId: "t1",
            messageId: "m2",
          },
        },
        data: { resolved: false },
      });

      const result = await undoFinishWaitingAction(emailAccountId, {
        threadId: "t1",
        messageId: "m2",
        changes: [
          {
            id: (await trackerId("m1")) as string,
            followUpAppliedAt: followedUp.toISOString(),
          },
          { id: (await trackerId("m2")) as string, followUpAppliedAt: null },
        ],
      });

      expect(result?.serverError).toBeUndefined();
      expect(await stateOf("m1")).toMatchObject({
        resolved: false,
        followUpAppliedAt: null,
      });
      expect(await stateOf("m2")).toMatchObject({ resolved: false });
    });

    it("pressing Undo twice: the second ends without an error", async () => {
      await track("m1", { resolved: true, followUpAppliedAt: followedUp });
      await track("m2", { resolved: true, followUpAppliedAt: null });
      const input = {
        threadId: "t1",
        messageId: "m2",
        changes: [
          {
            id: (await trackerId("m1")) as string,
            followUpAppliedAt: followedUp.toISOString(),
          },
          { id: (await trackerId("m2")) as string, followUpAppliedAt: null },
        ],
      };

      const first = await undoFinishWaitingAction(emailAccountId, input);
      const second = await undoFinishWaitingAction(emailAccountId, input);

      expect(first?.serverError).toBeUndefined();
      expect(second?.serverError).toBeUndefined();
      expect(await stateOf("m1")).toMatchObject({ resolved: false });
      expect(await stateOf("m2")).toMatchObject({ resolved: false });
    });

    async function track(
      messageId: string,
      data: { resolved?: boolean; followUpAppliedAt: Date | null },
    ) {
      await prisma.threadTracker.create({
        data: {
          emailAccountId,
          threadId: "t1",
          messageId,
          sentAt,
          type: "AWAITING",
          ...data,
        },
      });
    }

    async function stateOf(messageId: string) {
      return prisma.threadTracker.findUniqueOrThrow({
        where: {
          emailAccountId_threadId_messageId: {
            emailAccountId,
            threadId: "t1",
            messageId,
          },
        },
        select: { resolved: true, followUpAppliedAt: true },
      });
    }

    async function trackerId(messageId: string) {
      return (
        await prisma.threadTracker.findFirst({
          where: { emailAccountId, messageId },
          select: { id: true },
        })
      )?.id;
    }
  },
);

async function cleanUp() {
  await prisma.user.deleteMany({ where: { id: user } });
}
