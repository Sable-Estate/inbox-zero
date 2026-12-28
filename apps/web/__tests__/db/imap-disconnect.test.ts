import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  saveImapMailbox,
  updateImapConnection,
} from "@/utils/imap/connection-store";
import { closeImapSource, createImapParts } from "@/utils/imap/create-provider";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { listImapMailboxesToSync } from "@/utils/imap/run-sync";
import { networkFor, settingsFor } from "@/utils/imap/test-helpers";
import { ImapConnectionError } from "@/utils/imap/errors";
import { clearAccountDisconnectedErrorIfResolved } from "@/utils/error-messages";

const userId = "imap-disc-user";
const address = "imap-disc-owner@example.invalid";
const logger = createScopedLogger("imap-disconnect-test");

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "a refused IMAP password (real database)",
  { timeout: 60_000 },
  () => {
    let server: FakeMailServer;
    let emailAccountId: string;

    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({ data: { id: userId, email: address } });
      server = await startFakeMailServer();
      server.user = address;
    });

    afterEach(async () => {
      if (emailAccountId) await closeImapSource(emailAccountId);
      await server.close();
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    async function link(password: string) {
      const saved = await saveImapMailbox({
        userId,
        email: address,
        settings: settingsFor(server, { username: address, password }),
      });
      emailAccountId = saved.emailAccountId;
    }

    const read = async () => {
      const { source } = await createImapParts({
        emailAccountId,
        logger,
        network: networkFor(server),
      });
      return source.use(async (client) => client.usable);
    };

    const disconnectedAt = async () =>
      (
        await prisma.emailAccount.findUniqueOrThrow({
          where: { id: emailAccountId },
          select: { account: { select: { disconnectedAt: true } } },
        })
      ).account.disconnectedAt;

    it("disconnects, leaves the cron list and makes no further sign-in", async () => {
      await link("wrong-made-up-pass");
      expect(await listImapMailboxesToSync()).toContain(emailAccountId);
      await expect(read()).rejects.toMatchObject({ kind: "password_refused" });
      expect(await disconnectedAt()).not.toBeNull();
      expect(await listImapMailboxesToSync()).not.toContain(emailAccountId);

      const before = server.imapConnections.total;
      await expect(read()).rejects.toBeInstanceOf(ImapConnectionError);
      expect(server.imapConnections.total).toBe(before);
    });

    it("comes back after a reconnect with a new password", async () => {
      await link("wrong-made-up-pass");
      await expect(read()).rejects.toBeInstanceOf(ImapConnectionError);
      await updateImapConnection({
        userId,
        emailAccountId,
        settings: settingsFor(server, { username: address }),
      });
      await clearAccountDisconnectedErrorIfResolved({ userId, logger });
      expect(await disconnectedAt()).toBeNull();
      expect(await read()).toBe(true);
    });

    it("does not disconnect for a password that was replaced meanwhile", async () => {
      await link("wrong-made-up-pass");
      const { source } = await createImapParts({
        emailAccountId,
        logger,
        network: networkFor(server),
      });
      await updateImapConnection({
        userId,
        emailAccountId,
        settings: settingsFor(server, { username: address }),
      });
      await expect(source.use(async (c) => c.usable)).rejects.toMatchObject({
        kind: "password_refused",
      });
      expect(await disconnectedAt()).toBeNull();
    });

    it("does not disconnect when the server asks to slow down", async () => {
      await link(server.password);
      server.switches.slowDown = true;
      await expect(read()).rejects.toMatchObject({ kind: "throttled" });
      expect(await disconnectedAt()).toBeNull();
    });
  },
);

async function cleanup() {
  await prisma.emailAccount.deleteMany({ where: { email: address } });
  await prisma.account.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
}
