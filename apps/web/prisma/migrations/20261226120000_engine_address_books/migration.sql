-- AlterTable
ALTER TABLE "EnginePerson" ADD COLUMN "nextLinkAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "EngineMailReader" ADD COLUMN "bccCursor" TEXT,
ADD COLUMN "bccDone" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "bccOn" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "EngineBookSync" (
    "connectionId" TEXT NOT NULL,
    "nextAt" TIMESTAMP(3) NOT NULL,
    "holdUntil" TIMESTAMP(3),
    "tries" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),

    CONSTRAINT "EngineBookSync_pkey" PRIMARY KEY ("connectionId")
);

-- CreateTable
CREATE TABLE "EngineAddressBook" (
    "connectionId" TEXT NOT NULL,
    "book" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "syncToken" TEXT,
    "lastRunId" TEXT,
    "lastFullAt" TIMESTAMP(3),
    "nextRunAt" TIMESTAMP(3) NOT NULL,
    "runId" TEXT,
    "runMode" TEXT,
    "runPage" INTEGER NOT NULL DEFAULT 0,
    "runCursor" TEXT,
    "runToken" TEXT,
    "entryCount" INTEGER NOT NULL DEFAULT 0,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "restKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EngineAddressBook_pkey" PRIMARY KEY ("connectionId","book")
);

-- CreateTable
CREATE TABLE "EngineContactLinkRead" (
    "connectionId" TEXT NOT NULL,
    "contactKey" TEXT NOT NULL,
    "itemId" TEXT,
    "readAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EngineContactLinkRead_pkey" PRIMARY KEY ("connectionId","contactKey")
);

-- CreateIndex
CREATE INDEX "EngineBookSync_nextAt_idx" ON "EngineBookSync"("nextAt");

-- AddForeignKey
ALTER TABLE "EngineBookSync" ADD CONSTRAINT "EngineBookSync_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EngineConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EngineAddressBook" ADD CONSTRAINT "EngineAddressBook_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EngineConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EngineContactLinkRead" ADD CONSTRAINT "EngineContactLinkRead_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EngineConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
