-- AlterTable
ALTER TABLE "StorageFile" ADD COLUMN "spaceId" TEXT;
ALTER TABLE "StorageFile" ADD COLUMN "spaceName" TEXT;

-- AlterTable
ALTER TABLE "StorageSyncState" ADD COLUMN "spaceId" TEXT;
ALTER TABLE "StorageSyncState" ADD COLUMN "spaceName" TEXT;
ALTER TABLE "StorageSyncState" ADD COLUMN "lastAttemptAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "StorageFile_connectionKey_spaceId_deletedAt_lastSeenAt_idx" ON "StorageFile"("connectionKey", "spaceId", "deletedAt", "lastSeenAt");

-- Linked Shared Drives are listed once more so their files arrive through the
-- drive's own change list; the next pass rebuilds the cursor from a full listing.
UPDATE "StorageSyncState" SET "cursor" = NULL WHERE "source" = 'google';
