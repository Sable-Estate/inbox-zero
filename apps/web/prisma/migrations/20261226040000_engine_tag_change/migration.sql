-- CreateTable
CREATE TABLE "EngineTagChange" (
    "connectionId" TEXT NOT NULL,
    "refKind" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "tagId" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "prelude" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EngineTagChange_pkey" PRIMARY KEY ("connectionId","refKind","ref","tagId")
);

-- CreateIndex
CREATE INDEX "EngineTagChange_personId_idx" ON "EngineTagChange"("personId");

-- CreateIndex
CREATE INDEX "EngineTagChange_nextTryAt_idx" ON "EngineTagChange"("nextTryAt");

-- AddForeignKey
ALTER TABLE "EngineTagChange" ADD CONSTRAINT "EngineTagChange_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "EngineConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
