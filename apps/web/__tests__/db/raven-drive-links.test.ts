import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";

const userId = "raven-links-person";

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "Raven Drive links (real database)",
  () => {
    beforeEach(async () => {
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.user.create({
        data: { id: userId, email: "raven-links@example.com" },
      });
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.$disconnect();
    });

    it("stores creator, space, item and expiry and enforces unique share ids", async () => {
      const expiresAt = new Date("2027-01-02T00:00:00Z");
      const link = await prisma.ravenDriveLink.create({
        data: {
          userId,
          spaceId: "space-one",
          itemId: "item-one",
          shareId: "share-one",
          expiresAt,
        },
      });
      expect(link).toMatchObject({
        userId,
        spaceId: "space-one",
        itemId: "item-one",
        shareId: "share-one",
        expiresAt,
      });
      await expect(
        prisma.ravenDriveLink.create({
          data: {
            userId,
            spaceId: "space-two",
            itemId: "item-two",
            shareId: "share-one",
            expiresAt,
          },
        }),
      ).rejects.toThrow();
    });

    it("removes a person's link records with the person", async () => {
      await prisma.ravenDriveLink.create({
        data: {
          userId,
          spaceId: "space-one",
          itemId: "item-one",
          shareId: "share-two",
          expiresAt: new Date("2027-01-02T00:00:00Z"),
        },
      });
      await prisma.user.delete({ where: { id: userId } });
      expect(await prisma.ravenDriveLink.count({ where: { userId } })).toBe(0);
    });
  },
);
