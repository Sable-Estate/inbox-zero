import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import prisma from "@/utils/prisma";
import { betterAuthConfig } from "@/utils/auth";
import { provisionMissingDrives } from "@/utils/mcp/drive-provisioning";
import { createScopedLogger } from "@/utils/logger";

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;

const sweepEmails = [
  "drive-sweep-a@example.com",
  "drive-sweep-b@example.com",
  "drive-sweep-none@example.com",
];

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
      await prisma.user.deleteMany({
        where: { email: { in: [...emails, ...sweepEmails] } },
      });
    });
    afterAll(async () => {
      await prisma.user.deleteMany({
        where: { email: { in: [...emails, ...sweepEmails] } },
      });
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
      expect(fetchFn).not.toHaveBeenCalled();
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

    test("the sweep links people without a membership, and only those with a drive", async () => {
      vi.stubEnv("PDS_DOMAIN_ID", "example");
      vi.stubEnv("PDS_API_KEY", "");
      vi.stubEnv("PDS_API_KEY_OWNER_EMAILS", "");
      vi.stubEnv("PDS_ENDPOINT", "https://drive.example.invalid");
      vi.stubEnv("PDS_ACCESS_KEY_ID", "test-id");
      vi.stubEnv("PDS_ACCESS_KEY_SECRET", "test-secret");
      const verified = await createPerson(sweepEmails[0], true);
      const withoutDrive = await createPerson(sweepEmails[1], true);
      const noMailbox = await prisma.user.create({
        data: { email: sweepEmails[2] },
      });
      const calls: string[] = [];
      const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        const body = JSON.parse(String(init.body));
        calls.push(path);
        if (path === "/v2/user/search")
          return json({
            items:
              body.email === sweepEmails[0]
                ? [{ user_id: "made-up-drive-user", email: body.email }]
                : [],
          });
        if (path === "/v2/drive/list")
          return json({ items: [{ drive_id: "made-up-drive" }] });
        throw new Error(`Unexpected drive call: ${path}`);
      });

      await provisionMissingDrives({
        fetchFn: fetchFn as never,
        logger: createScopedLogger("drive-choice-test"),
      });

      const linked = await prisma.user.findUniqueOrThrow({
        where: { id: verified.id },
      });
      expect(linked.pdsUserId).toBe("made-up-drive-user");
      const unlinked = await prisma.user.findUniqueOrThrow({
        where: { id: withoutDrive.id },
      });
      expect(unlinked.pdsUserId).toBeNull();
      expect(unlinked.driveProvisioningAttemptedAt).not.toBeNull();
      const untouched = await prisma.user.findUniqueOrThrow({
        where: { id: noMailbox.id },
      });
      expect(untouched.driveProvisioningAttemptedAt).toBeNull();
      expect(calls).not.toContain("/v2/user/create");
      expect(calls).not.toContain("/v2/drive/create");
    });
  },
);

function json(value: unknown) {
  return new Response(JSON.stringify(value), { status: 200 });
}

// A Google sign-in whose token says the address is verified.
async function createPerson(email: string, verified: boolean) {
  const user = await prisma.user.create({ data: { email } });
  const claims = Buffer.from(
    JSON.stringify({ email, email_verified: verified }),
  ).toString("base64url");
  const account = await prisma.account.create({
    data: {
      userId: user.id,
      provider: "google",
      providerAccountId: email,
      type: "oauth",
      id_token: `e30.${claims}.c2ln`,
    },
  });
  await prisma.emailAccount.create({
    data: { email, userId: user.id, accountId: account.id },
  });
  return user;
}
