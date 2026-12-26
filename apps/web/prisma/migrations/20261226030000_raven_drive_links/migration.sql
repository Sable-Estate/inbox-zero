CREATE TABLE "RavenDriveLink" (
  "id" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "userId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "shareId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RavenDriveLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RavenDriveLink_shareId_key" ON "RavenDriveLink"("shareId");
CREATE INDEX "RavenDriveLink_userId_spaceId_itemId_idx" ON "RavenDriveLink"("userId", "spaceId", "itemId");
ALTER TABLE "RavenDriveLink" ADD CONSTRAINT "RavenDriveLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
