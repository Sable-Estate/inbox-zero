import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import {
  getImapServersForUser,
  ImapAccountConflictError,
  loadImapAccount,
  saveImapMailbox,
  updateImapConnection,
} from "@/utils/imap/connection-store";
import { createPrismaSyncLease } from "@/utils/imap/sync-lease";
import type { ImapAccountSettings } from "@/utils/imap/connection";

const userA = "imap-db-user-a";
const userB = "imap-db-user-b";
const address = "imap-db-owner@example.invalid";
const password = "made-up-password-for-tests";

const settings: ImapAccountSettings = {
  username: address,
  password,
  imap: { host: "imap.example.invalid", port: 993, security: "tls" },
  smtp: { host: "smtp.example.invalid", port: 465, security: "tls" },
};

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "imap mailboxes (real database)",
  { timeout: 60_000 },
  () => {
    beforeEach(async () => {
      await cleanup();
      for (const [id, email] of [
        [userA, "imap-db-a@example.invalid"],
        [userB, "imap-db-b@example.invalid"],
      ]) {
        await prisma.user.create({ data: { id, email } });
      }
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    it("keeps the password encrypted and reads it back", async () => {
      const { emailAccountId } = await saveImapMailbox({
        userId: userA,
        email: address,
        settings,
      });
      const [raw] = await prisma.$queryRaw<{ password: string }[]>`
        SELECT "password" FROM "ImapConnection" WHERE "emailAccountId" = ${emailAccountId}`;
      expect(raw.password).not.toContain(password);
      const loaded = await loadImapAccount(emailAccountId);
      expect(loaded?.settings.password).toBe(password);
    });

    it("never takes over another person's mailbox", async () => {
      await saveImapMailbox({ userId: userA, email: address, settings });
      await expect(
        saveImapMailbox({ userId: userB, email: address, settings }),
      ).rejects.toBeInstanceOf(ImapAccountConflictError);
      const accounts = await prisma.emailAccount.findMany({
        where: { email: address },
      });
      expect(accounts.map((a) => a.userId)).toEqual([userA]);
    });

    it("a person can't open or change another person's IMAP mailbox", async () => {
      const { emailAccountId } = await saveImapMailbox({
        userId: userA,
        email: address,
        settings,
      });
      expect(
        await getImapServersForUser({ userId: userB, emailAccountId }),
      ).toBeNull();
      await expect(
        updateImapConnection({
          userId: userB,
          emailAccountId,
          settings: { ...settings, password: "another-made-up-password" },
        }),
      ).rejects.toBeInstanceOf(ImapAccountConflictError);
      const loaded = await loadImapAccount(emailAccountId);
      expect(loaded?.settings.password).toBe(password);
      const own = await getImapServersForUser({
        userId: userA,
        emailAccountId,
      });
      expect(JSON.stringify(own)).not.toContain(password);
    });

    it("lets one of several runs at once read the mailbox", async () => {
      const { emailAccountId } = await saveImapMailbox({
        userId: userA,
        email: address,
        settings,
      });
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          createPrismaSyncLease(emailAccountId).acquire(),
        ),
      );
      expect(results.filter((r) => r === "acquired")).toHaveLength(1);
      expect(results.filter((r) => r === "busy")).toHaveLength(7);
    });

    it("lets a run in again after the lease is released, but not while paused", async () => {
      const { emailAccountId } = await saveImapMailbox({
        userId: userA,
        email: address,
        settings,
      });
      const lease = createPrismaSyncLease(emailAccountId);
      expect(await lease.acquire()).toBe("acquired");
      await lease.release();
      expect(await lease.acquire()).toBe("acquired");
      await lease.release();
      await lease.pause(new Date(Date.now() + 60_000));
      expect(await lease.acquire()).toBe("paused");
    });

    it("removes the connection, labels and index when the mailbox is unlinked", async () => {
      const { emailAccountId } = await saveImapMailbox({
        userId: userA,
        email: address,
        settings,
      });
      const label = await prisma.imapLabel.create({
        data: { emailAccountId, name: "Plans" },
      });
      await prisma.imapMessageLabel.create({
        data: { emailAccountId, messageKey: "k1", labelId: label.id },
      });
      await prisma.emailAccount.delete({ where: { id: emailAccountId } });
      expect(
        await prisma.imapConnection.count({ where: { emailAccountId } }),
      ).toBe(0);
      expect(await prisma.imapLabel.count({ where: { emailAccountId } })).toBe(
        0,
      );
      expect(
        await prisma.imapMessageLabel.count({ where: { emailAccountId } }),
      ).toBe(0);
    });
  },
);

async function cleanup() {
  await prisma.emailAccount.deleteMany({ where: { email: address } });
  await prisma.account.deleteMany({
    where: { userId: { in: [userA, userB] } },
  });
  await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
}
