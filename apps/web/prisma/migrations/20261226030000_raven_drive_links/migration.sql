CREATE TABLE "ravenDriveLink" (
  "id" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "userId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "shareId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ravenDriveLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ravenDriveLink_shareId_key" ON "ravenDriveLink"("shareId");
CREATE INDEX "ravenDriveLink_userId_spaceId_itemId_idx" ON "ravenDriveLink"("userId", "spaceId", "itemId");
CREATE INDEX "user_driveProvisioningAttemptedAt_idx" ON "user"("driveProvisioningAttemptedAt");
ALTER TABLE "ravenDriveLink" ADD CONSTRAINT "ravenDriveLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
