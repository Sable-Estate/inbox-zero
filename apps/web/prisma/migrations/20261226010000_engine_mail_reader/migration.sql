-- CreateTable
CREATE TABLE "EngineMailReader" (
    "connectionId" TEXT NOT NULL,
    "after" TIMESTAMP(3) NOT NULL,
    "before" TIMESTAMP(3) NOT NULL,
    "changeCursor" TEXT,
    "catchupCursor" TEXT,
    "catchupDone" BOOLEAN NOT NULL DEFAULT false,
    "nextReadAt" TIMESTAMP(3) NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),

    CONSTRAINT "EngineMailReader_pkey" PRIMARY KEY ("connectionId")
);

-- CreateTable
CREATE TABLE "EngineMailItem" (
    "connectionId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "version" BIGINT,
    "mark" TEXT,
    "files" INTEGER NOT NULL DEFAULT 0,
    "due" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EngineMailItem_pkey" PRIMARY KEY ("connectionId","messageId")
);

-- CreateIndex
CREATE INDEX "EngineMailReader_nextReadAt_idx" ON "EngineMailReader"("nextReadAt");

-- CreateIndex
CREATE INDEX "EngineMailItem_connectionId_due_seq_idx" ON "EngineMailItem"("connectionId", "due", "seq");

-- AddForeignKey
ALTER TABLE "EngineMailReader" ADD CONSTRAINT "EngineMailReader_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EngineConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EngineMailItem" ADD CONSTRAINT "EngineMailItem_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EngineConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
