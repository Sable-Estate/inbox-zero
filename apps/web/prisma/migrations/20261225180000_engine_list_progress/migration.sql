-- AlterTable
ALTER TABLE "EngineConnection" ADD COLUMN     "holdUntil" TIMESTAMP(3),
ADD COLUMN     "listCursor" TEXT,
ADD COLUMN     "listFailed" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "listId" TEXT,
ADD COLUMN     "listReading" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "listPage" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "listStartedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "EngineOutbox" ADD COLUMN     "parkedItems" JSONB,
ADD COLUMN     "partSize" INTEGER;

-- CreateTable
CREATE TABLE "EngineListItem" (
    "connectionId" TEXT NOT NULL,
    "listId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "version" BIGINT NOT NULL,

    CONSTRAINT "EngineListItem_pkey" PRIMARY KEY ("connectionId","listId","itemId")
);

-- AddForeignKey
ALTER TABLE "EngineListItem" ADD CONSTRAINT "EngineListItem_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EngineConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
