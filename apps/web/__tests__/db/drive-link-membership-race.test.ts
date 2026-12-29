import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import { syncDriveLinkToMemberships } from "@/utils/mcp/drive-link";

const userId = "drive-race-user";
const firstAccount = "drive-race-account-1";
const secondAccount = "drive-race-account-2";
const firstOrganization = "drive-race-org-1";
const secondOrganization = "drive-race-org-2";
const ROUNDS = 50;

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "the drive mark when two membership changes happen at the same moment (real database)",
  { timeout: 180_000 },
  () => {
    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({
        data: { id: userId, email: "drive-race@example.com" },
      });
      for (const [index, emailAccountId] of [
        firstAccount,
        secondAccount,
      ].entries()) {
        const account = await prisma.account.create({
          data: {
            userId,
            provider: "google",
            providerAccountId: `drive-race-provider-${index}`,
          },
        });
        await prisma.emailAccount.create({
          data: {
            id: emailAccountId,
            accountId: account.id,
            userId,
            email: `drive-race-${index}@example.com`,
          },
        });
      }
      for (const [index, organizationId] of [
        firstOrganization,
        secondOrganization,
      ].entries())
        await prisma.organization.create({
          data: {
            id: organizationId,
            name: `Drive race ${index}`,
            slug: organizationId,
          },
        });
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    // One mailbox holds one membership at a time, so the person is re-added
    // through their other mailbox: both changes really run at the same moment.
    it(`${ROUNDS} rounds of a removal and a re-add at the same moment end with the drive open`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await startRound([[firstOrganization, firstAccount]]);

        await Promise.all([
          removeMembership(firstAccount),
          addMembership(secondAccount, secondOrganization),
        ]);

        expect(await membershipCount(), `round ${round}`).toBe(1);
        expect(await driveLinkEndedAt(), `round ${round}`).toBeNull();
      }
    });

    it(`${ROUNDS} rounds of two removals from two organisations at the same moment end with the drive closed`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await startRound([
          [firstOrganization, firstAccount],
          [secondOrganization, secondAccount],
        ]);

        await Promise.all([
          removeMembership(firstAccount),
          removeMembership(secondAccount),
        ]);

        expect(await membershipCount(), `round ${round}`).toBe(0);
        expect(await driveLinkEndedAt(), `round ${round}`).toBeInstanceOf(Date);
      }
    });

    it("keeps the date the mark already has while no organisation has the person", async () => {
      const endedAt = new Date("2026-01-02T03:04:05.000Z");
      await prisma.user.update({
        where: { id: userId },
        data: { driveLinkEndedAt: endedAt },
      });

      await prisma.$transaction(syncDriveLinkToMemberships(userId));

      expect(await driveLinkEndedAt()).toEqual(endedAt);
    });

    it("a removal that fails leaves the membership and the mark as they were", async () => {
      await startRound([[firstOrganization, firstAccount]]);

      await expect(
        prisma.$transaction([
          prisma.member.delete({ where: { emailAccountId: firstAccount } }),
          ...syncDriveLinkToMemberships(userId),
          // An organisation that is not there, so the transaction is undone.
          prisma.member.create({
            data: {
              organizationId: "drive-race-missing",
              emailAccountId: secondAccount,
              role: "member",
            },
          }),
        ]),
      ).rejects.toThrow();

      expect(await membershipCount()).toBe(1);
      expect(await driveLinkEndedAt()).toBeNull();
    });
  },
);

/** A removal saved with the mark write, the way the member action runs it. */
function removeMembership(emailAccountId: string) {
  return prisma.$transaction([
    prisma.member.delete({ where: { emailAccountId } }),
    ...syncDriveLinkToMemberships(userId),
  ]);
}

/** A membership saved with the mark write, the way an accepted invitation runs it. */
function addMembership(emailAccountId: string, organizationId: string) {
  return prisma.$transaction([
    prisma.member.create({
      data: { organizationId, emailAccountId, role: "member" },
    }),
    ...syncDriveLinkToMemberships(userId),
  ]);
}

async function startRound(
  memberships: [organizationId: string, emailAccountId: string][],
) {
  await prisma.member.deleteMany({
    where: { emailAccountId: { in: [firstAccount, secondAccount] } },
  });
  await prisma.user.update({
    where: { id: userId },
    data: { driveLinkEndedAt: null },
  });
  for (const [organizationId, emailAccountId] of memberships)
    await prisma.member.create({
      data: { organizationId, emailAccountId, role: "member" },
    });
}

async function membershipCount() {
  return prisma.member.count({ where: { emailAccount: { userId } } });
}

async function driveLinkEndedAt() {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { driveLinkEndedAt: true },
  });
  return user?.driveLinkEndedAt ?? null;
}

async function cleanup() {
  await prisma.organization.deleteMany({
    where: { id: { in: [firstOrganization, secondOrganization] } },
  });
  await prisma.user.deleteMany({ where: { id: userId } });
}
