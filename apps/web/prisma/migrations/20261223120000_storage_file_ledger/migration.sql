-- CreateTable
CREATE TABLE "StorageFile" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "connectionKey" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT,
    "sizeBytes" BIGINT,
    "folderPath" TEXT,
    "providerCreatedAt" TIMESTAMP(3),
    "providerModifiedAt" TIMESTAMP(3),
    "ownerEmail" TEXT,
    "shared" BOOLEAN NOT NULL DEFAULT false,
    "webUrl" TEXT,
    "checksum" TEXT,
    "sourceMessageId" TEXT,
    "sourceAttachmentId" TEXT,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    "driveConnectionId" TEXT,
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "StorageFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StorageSyncState" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "connectionKey" TEXT NOT NULL,
    "cursor" TEXT,
    "lastFullSyncAt" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "driveConnectionId" TEXT,
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "StorageSyncState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StorageFile_emailAccountId_deletedAt_providerModifiedAt_idx" ON "StorageFile"("emailAccountId", "deletedAt", "providerModifiedAt");

-- CreateIndex
CREATE INDEX "StorageFile_emailAccountId_name_idx" ON "StorageFile"("emailAccountId", "name");

-- CreateIndex
CREATE INDEX "StorageFile_emailAccountId_sourceMessageId_idx" ON "StorageFile"("emailAccountId", "sourceMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "StorageFile_connectionKey_fileId_key" ON "StorageFile"("connectionKey", "fileId");

-- CreateIndex
CREATE UNIQUE INDEX "StorageSyncState_connectionKey_key" ON "StorageSyncState"("connectionKey");

-- CreateIndex
CREATE INDEX "StorageSyncState_emailAccountId_idx" ON "StorageSyncState"("emailAccountId");

-- AddForeignKey
ALTER TABLE "StorageFile" ADD CONSTRAINT "StorageFile_driveConnectionId_fkey" FOREIGN KEY ("driveConnectionId") REFERENCES "DriveConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageFile" ADD CONSTRAINT "StorageFile_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageSyncState" ADD CONSTRAINT "StorageSyncState_driveConnectionId_fkey" FOREIGN KEY ("driveConnectionId") REFERENCES "DriveConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageSyncState" ADD CONSTRAINT "StorageSyncState_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

