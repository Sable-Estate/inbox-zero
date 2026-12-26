import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import prisma from "@/utils/prisma";
import { betterAuthConfig } from "@/utils/auth";
import { provisionMissingDrives } from "@/utils/mcp/drive-provisioning";
import { createScopedLogger } from "@/utils/logger";

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;

const emails = [
  "drive-choice-off@example.com",
  "drive-choice-on@example.com",
  "drive-choice-existing@example.com",
];

describe.skipIf(!RUN_DB_TESTS)(
  "Raven Drive choice at sign-up (real database)",
  { timeout: 30_000 },
  () => {
    beforeEach(async () => {
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
    });
    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email: { in: emails } } });
    });

    // Runs the real create hook, then the real adapter insert, so a field the
    // adapter would drop (undeclared in additionalFields) fails here.
    async function createUser(email: string, cookie: string | undefined) {
      const context = {
        getCookie: () => cookie,
        setCookie: vi.fn(),
        getSignedCookie: async () => null,
        context: {
          secret: "test",
          createAuthCookie: () => ({ name: "marker", attributes: {} }),
        },
      };
      const options = (betterAuthConfig as any).options;
      const hooked = await options.databaseHooks.user.create.before(
        { email, name: "Test Person" },
        context,
      );
      const authContext = await (betterAuthConfig as any).$context;
      await authContext.adapter.create({
        model: "user",
        data: { email, name: "Test Person", ...hooked?.data },
      });
      return prisma.user.findUniqueOrThrow({ where: { email } });
    }

    test("new person, switch off: no drive, also when they join a company at once and when the sweep runs", async () => {
      const user = await createUser(emails[0], "off");
      expect(user.ravenDriveEnabled).toBe(false);

      // Joining a company at once: the row is already off in the same write.
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: emails[0],
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: { email: emails[0], userId: user.id, accountId: account.id },
      });
      const organization = await prisma.organization.create({
        data: { name: "Drive choice test", slug: `drive-choice-${Date.now()}` },
      });
      await prisma.member.create({
        data: {
          emailAccountId: emailAccount.id,
          organizationId: organization.id,
          role: "member",
        },
      });

      const fetchFn = vi.fn();
      const results = await provisionMissingDrives({
        fetchFn: fetchFn as never,
        logger: createScopedLogger("drive-choice-test"),
      });
      expect(fetchFn).not.toHaveBeenCalled();
      expect(results.attempted).toBe(0);
      const after = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
      });
      expect(after.pdsUserId).toBeNull();
      expect(after.driveProvisioningAttemptedAt).toBeNull();

      await prisma.organization.delete({ where: { id: organization.id } });
    });

    test("new person, switch untouched: drive", async () => {
      const user = await createUser(emails[1], undefined);
      expect(user.ravenDriveEnabled).toBe(true);
    });

    test("a strange value means on", async () => {
      const user = await createUser(emails[1], "banana");
      expect(user.ravenDriveEnabled).toBe(true);
    });

    test("existing person with a drive, switch off at sign-in: nothing changes", async () => {
      await existingPersonKeeps(true, "p-1");
    });

    test("existing person without, switch on: nothing changes", async () => {
      await existingPersonKeeps(false, null);
    });

    async function existingPersonKeeps(
      enabled: boolean,
      pdsUserId: string | null,
    ) {
      await prisma.user.create({
        data: { email: emails[2], ravenDriveEnabled: enabled, pdsUserId },
      });
      const options = (betterAuthConfig as any).options;
      // Sign-in of an existing person never reaches create.before; update must
      // not read the cookie either, whatever it says.
      for (const cookie of ["off", undefined]) {
        await options.databaseHooks.user.update.before(
          { name: "x" },
          { getCookie: () => cookie, setCookie: vi.fn() },
        );
      }
      const user = await prisma.user.findUniqueOrThrow({
        where: { email: emails[2] },
      });
      expect(user.ravenDriveEnabled).toBe(enabled);
      expect(user.pdsUserId).toBe(pdsUserId);
    }

    test("existing person: the cookie is not read, nothing changes", async () => {
      await prisma.user.create({
        data: { email: emails[2], ravenDriveEnabled: true, pdsUserId: "p-1" },
      });
      const options = (betterAuthConfig as any).options;
      await options.databaseHooks.user.update.before(
        { name: "x" },
        {
          getCookie: () => "off",
          setCookie: vi.fn(),
        },
      );
      const user = await prisma.user.findUniqueOrThrow({
        where: { email: emails[2] },
      });
      expect(user.ravenDriveEnabled).toBe(true);
      expect(user.pdsUserId).toBe("p-1");
    });
  },
);
