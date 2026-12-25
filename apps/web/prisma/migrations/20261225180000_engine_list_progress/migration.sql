-- AlterTable
ALTER TABLE "EngineConnection" ADD COLUMN     "holdUntil" TIMESTAMP(3),
ADD COLUMN     "listCursor" TEXT,
ADD COLUMN     "listFailed" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "listId" TEXT,
ADD COLUMN     "listReading" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "listPage" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "listStartedAt" TIMESTAMP(3),
ADD COLUMN     "listWanted" JSONB;

-- AlterTable
ALTER TABLE "EngineOutbox" ADD COLUMN     "parkedItems" JSONB;
