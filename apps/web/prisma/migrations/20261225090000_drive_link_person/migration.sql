ALTER TABLE "User" ADD COLUMN "pdsUserId" TEXT;
ALTER TABLE "User" ADD COLUMN "driveLinkEndedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "User_pdsUserId_key" ON "User"("pdsUserId");
