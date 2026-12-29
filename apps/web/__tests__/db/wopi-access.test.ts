import { NextRequest, NextResponse } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { createWopiToken, wopiFileRef } from "@/utils/collabora/token";
import { authorizeWopi } from "@/utils/collabora/wopi-access";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/collabora/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/collabora/config")>()),
  getCollaboraConfig: () => ({
    publicUrl: "https://editor.example.test",
    internalUrl: "https://editor.example.test",
    allowUnsignedCalls: true,
  }),
}));
vi.mock("@/utils/collabora/discovery", () => ({
  getCollaboraDiscovery: async () => ({
    actionUrl: () => null,
    proofKey: null,
  }),
  refreshCollaboraDiscovery: async () => ({
    actionUrl: () => null,
    proofKey: null,
  }),
}));
vi.mock("@/utils/mcp/pds", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcp/pds")>()),
  resolvePdsDriveId: async () => OWN_DRIVE,
  getPdsConfig: () => ({
    domainId: "d",
    parentFileId: "root",
    endpoint: "https://drive.example.test",
    shareBaseUrl: "https://s/",
    accessKeyId: "id",
    accessKeySecret: "secret",
  }),
}));

const userId = "wopi-db-user";
const sessionId = "wopi-db-session";
const emailAccountId = "wopi-db-account";
const organizationId = "wopi-db-org";
const teamId = "wopi-db-team";
const driveId = "wopi-db-drive";
const fileId = "wopi-db-file";
const OWN_DRIVE = "wopi-db-own-drive";
const ref = wopiFileRef(driveId, fileId);

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "the editor's access checks against real sign-ins and team membership (real database)",
  { timeout: 60_000 },
  () => {
    beforeEach(async () => {
      // Only the drive's own answer for the person's personal space is made up.
      vi.stubGlobal("fetch", async () =>
        Response.json({ items: [{ drive_id: OWN_DRIVE }] }),
      );
      await cleanup();
      await prisma.user.create({
        data: {
          id: userId,
          email: "wopi-db@example.com",
          ravenDriveEnabled: true,
          pdsUserId: "pds-made-up",
        },
      });
      await prisma.session.create({
        data: {
          id: sessionId,
          sessionToken: "wopi-db-token",
          userId,
          expires: new Date(Date.now() + 3_600_000),
        },
      });
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "google",
          providerAccountId: "wopi-db-provider",
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: emailAccountId,
          accountId: account.id,
          userId,
          email: "wopi-db-mailbox@example.com",
        },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Wopi DB", slug: organizationId },
      });
      const member = await prisma.member.create({
        data: { organizationId, emailAccountId },
      });
      await prisma.orgTeam.create({
        data: {
          id: teamId,
          organizationId,
          name: "Made-up team",
          slug: "made-up",
          pdsDriveId: driveId,
          quotaBytes: BigInt(1_000_000),
          spaceStatus: "READY",
        },
      });
      await prisma.orgTeamMember.create({
        data: { teamId, memberId: member.id },
      });
    });

    afterAll(async () => {
      vi.unstubAllGlobals();
      await cleanup();
      await prisma.$disconnect();
    });

    it("lets a person on the team open and save", async () => {
      expect(await decision(false)).toBe(200);
      expect(await decision(true)).toBe(200);
    });

    it("refuses a save after the person was signed out everywhere", async () => {
      expect(await decision(false)).toBe(200);
      await prisma.session.deleteMany({ where: { userId } });
      expect(await decision(true)).toBe(401);
    });

    it("refuses a save after the person was removed from the team", async () => {
      expect(await decision(false)).toBe(200);
      await prisma.orgTeamMember.deleteMany({ where: { teamId } });
      expect(await decision(true)).toBe(401);
    });

    it("refuses a save in the person's own space after the mailbox was unlinked", async () => {
      // No team is involved here, so only the mailbox decides.
      await prisma.orgTeamMember.deleteMany({ where: { teamId } });
      await prisma.member.deleteMany({ where: { emailAccountId } });
      expect(await decision(false, sessionId, OWN_DRIVE)).toBe(200);
      expect(await decision(true, sessionId, OWN_DRIVE)).toBe(200);
      await prisma.emailAccount.delete({ where: { id: emailAccountId } });
      expect(await decision(true, sessionId, OWN_DRIVE)).toBe(401);
    });

    it("refuses a save with another person's sign-in", async () => {
      await prisma.user.create({
        data: { id: `${userId}-2`, email: "wopi-db-2@example.com" },
      });
      await prisma.session.create({
        data: {
          id: `${sessionId}-2`,
          sessionToken: "wopi-db-token-2",
          userId: `${userId}-2`,
          expires: new Date(Date.now() + 3_600_000),
        },
      });
      await prisma.session.delete({ where: { id: sessionId } });
      expect(await decision(true, `${sessionId}-2`)).toBe(401);
    });

    it("refuses a save once the sign-in has expired", async () => {
      await prisma.session.update({
        where: { id: sessionId },
        data: { expires: new Date(Date.now() - 1000) },
      });
      expect(await decision(true)).toBe(401);
    });
  },
);

async function decision(write: boolean, session = sessionId, drive = driveId) {
  const fileRef = wopiFileRef(drive, fileId);
  const token = createWopiToken({
    userId,
    sessionId: session,
    emailAccountId,
    ...(drive === OWN_DRIVE ? {} : { spaceId: drive }),
    driveId: drive,
    fileId,
    write: true,
  });
  const request = new NextRequest(
    `http://localhost:3000/api/wopi/files/${fileRef}?access_token=${token}`,
  );
  const result = await authorizeWopi(request, fileRef, { write });
  return result instanceof NextResponse ? result.status : 200;
}

async function cleanup() {
  await prisma.orgTeam.deleteMany({ where: { id: teamId } });
  await prisma.member.deleteMany({ where: { organizationId } });
  await prisma.organization.deleteMany({ where: { id: organizationId } });
  await prisma.user.deleteMany({
    where: { id: { in: [userId, `${userId}-2`] } },
  });
}
