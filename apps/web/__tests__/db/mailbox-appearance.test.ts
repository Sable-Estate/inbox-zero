import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { updateMailboxAppearanceAction } from "@/utils/actions/all-accounts";
import { MAILBOX_COLORS } from "@/utils/mailbox/mailbox-display";

vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: userId, email: "appearance-mine@example.com" },
  })),
}));

const userId = "mailbox-appearance-test-user";
const otherUserId = "mailbox-appearance-test-other-user";
const mine = "mailbox-appearance-mine";
const theirs = "mailbox-appearance-theirs";

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "mailbox name and colour (real database)",
  () => {
    beforeEach(async () => {
      await prisma.user.deleteMany({
        where: { id: { in: [userId, otherUserId] } },
      });
      await prisma.user.create({
        data: { id: userId, email: "appearance-mine@example.com" },
      });
      await prisma.user.create({
        data: { id: otherUserId, email: "appearance-theirs@example.com" },
      });
      await createEmailAccount(userId, mine);
      await createEmailAccount(otherUserId, theirs);
    });
    afterAll(async () => {
      await prisma.user.deleteMany({
        where: { id: { in: [userId, otherUserId] } },
      });
    });

    it("gives the person's own mailbox a name and a colour", async () => {
      const result = await updateMailboxAppearanceAction({
        emailAccountId: mine,
        mailboxName: "Work",
        mailboxColor: MAILBOX_COLORS[1].id,
      });
      expect(result?.serverError).toBeUndefined();
      expect(await read(mine)).toEqual({
        mailboxName: "Work",
        mailboxColor: MAILBOX_COLORS[1].id,
      });
    });

    it("cannot name or colour another person's mailbox", async () => {
      const result = await updateMailboxAppearanceAction({
        emailAccountId: theirs,
        mailboxName: "Mine now",
        mailboxColor: MAILBOX_COLORS[1].id,
      });
      expect(result?.serverError).toBeDefined();
      expect(await read(theirs)).toEqual({
        mailboxName: null,
        mailboxColor: null,
      });
    });
  },
);

function read(id: string) {
  return prisma.emailAccount.findUniqueOrThrow({
    where: { id },
    select: { mailboxName: true, mailboxColor: true },
  });
}

async function createEmailAccount(ownerId: string, id: string) {
  const account = await prisma.account.create({
    data: { userId: ownerId, provider: "google", providerAccountId: id },
  });
  await prisma.emailAccount.create({
    data: {
      id,
      email: `${id}@example.com`,
      userId: ownerId,
      accountId: account.id,
    },
  });
}
