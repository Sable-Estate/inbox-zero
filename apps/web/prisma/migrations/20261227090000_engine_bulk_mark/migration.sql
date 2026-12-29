-- AlterTable
ALTER TABLE "EngineMailReader" ADD COLUMN "bulkCursor" TEXT,
ADD COLUMN "bulkDone" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "bulkSince" TIMESTAMP(3),
ADD COLUMN "ownAddresses" TEXT;
