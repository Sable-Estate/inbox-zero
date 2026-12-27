import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";

const userId = "salesforce-connection-user";
const otherId = "salesforce-connection-other";

const link = (id: string) => ({
  userId: id,
  isSandbox: false,
  instanceUrl: "https://made-up.my.salesforce.com",
  accessToken: "v1:made-up-ciphertext",
  refreshToken: "v1:made-up-ciphertext-2",
  expiresAt: new Date("2027-01-01T00:00:00Z"),
});

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "salesforce connection (real database)",
  { timeout: 60_000 },
  () => {
    beforeEach(async () => {
      await cleanup();
      for (const id of [userId, otherId]) {
        await prisma.user.create({
          data: { id, email: `${id}@example.invalid` },
        });
      }
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    it("keeps one link per person and replaces it on a new sign-in", async () => {
      await prisma.salesforceConnection.create({ data: link(userId) });
      await expect(
        prisma.salesforceConnection.create({ data: link(userId) }),
      ).rejects.toThrow();

      await prisma.salesforceConnection.upsert({
        where: { userId },
        create: link(userId),
        update: { isSandbox: true, needsReconnect: false },
      });
      const rows = await prisma.salesforceConnection.findMany({
        where: { userId },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].isSandbox).toBe(true);
    });

    it("keeps people apart and removes a link with its person", async () => {
      await prisma.salesforceConnection.create({ data: link(userId) });
      await prisma.salesforceConnection.create({ data: link(otherId) });
      await prisma.user.delete({ where: { id: userId } });
      expect(
        await prisma.salesforceConnection.findUnique({ where: { userId } }),
      ).toBeNull();
      expect(
        await prisma.salesforceConnection.findUnique({
          where: { userId: otherId },
        }),
      ).not.toBeNull();
    });
  },
);

async function cleanup() {
  await prisma.salesforceConnection.deleteMany({
    where: { userId: { in: [userId, otherId] } },
  });
  await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
}
