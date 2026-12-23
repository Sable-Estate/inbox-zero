-- CreateEnum
CREATE TYPE "StorageProvider" AS ENUM ('dropbox', 'box');

-- CreateTable
CREATE TABLE "StorageConnection" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "provider" "StorageProvider" NOT NULL,
    "email" TEXT NOT NULL,
    "providerAccountId" TEXT,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "expiresAt" TIMESTAMP(3),
    "isConnected" BOOLEAN NOT NULL DEFAULT true,
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "StorageConnection_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "StorageFile" ADD COLUMN "storageConnectionId" TEXT;

-- AlterTable
ALTER TABLE "StorageSyncState" ADD COLUMN "storageConnectionId" TEXT;

-- CreateIndex
CREATE INDEX "StorageConnection_emailAccountId_idx" ON "StorageConnection"("emailAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "StorageConnection_emailAccountId_provider_key" ON "StorageConnection"("emailAccountId", "provider");

-- AddForeignKey
ALTER TABLE "StorageConnection" ADD CONSTRAINT "StorageConnection_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageFile" ADD CONSTRAINT "StorageFile_storageConnectionId_fkey" FOREIGN KEY ("storageConnectionId") REFERENCES "StorageConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageSyncState" ADD CONSTRAINT "StorageSyncState_storageConnectionId_fkey" FOREIGN KEY ("storageConnectionId") REFERENCES "StorageConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
