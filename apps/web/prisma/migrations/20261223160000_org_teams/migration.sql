-- CreateEnum
CREATE TYPE "OrgTeamRole" AS ENUM ('LEAD', 'MEMBER');

-- CreateEnum
CREATE TYPE "TeamSpaceStatus" AS ENUM ('NONE', 'PROVISIONING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "orgTeam" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "pdsGroupId" TEXT,
    "pdsDriveId" TEXT,
    "quotaBytes" BIGINT NOT NULL,
    "spaceStatus" "TeamSpaceStatus" NOT NULL DEFAULT 'NONE',
    "spaceError" TEXT,

    CONSTRAINT "orgTeam_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orgTeamMember" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "teamId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "role" "OrgTeamRole" NOT NULL DEFAULT 'MEMBER',
    "pdsUserId" TEXT,

    CONSTRAINT "orgTeamMember_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "orgTeam_pdsGroupId_key" ON "orgTeam"("pdsGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "orgTeam_pdsDriveId_key" ON "orgTeam"("pdsDriveId");

-- CreateIndex
CREATE INDEX "orgTeam_organizationId_idx" ON "orgTeam"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "orgTeam_organizationId_slug_key" ON "orgTeam"("organizationId", "slug");

-- CreateIndex
CREATE INDEX "orgTeamMember_memberId_idx" ON "orgTeamMember"("memberId");

-- CreateIndex
CREATE UNIQUE INDEX "orgTeamMember_teamId_memberId_key" ON "orgTeamMember"("teamId", "memberId");

-- AddForeignKey
ALTER TABLE "orgTeam" ADD CONSTRAINT "orgTeam_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orgTeamMember" ADD CONSTRAINT "orgTeamMember_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "orgTeam"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orgTeamMember" ADD CONSTRAINT "orgTeamMember_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE CASCADE ON UPDATE CASCADE;
