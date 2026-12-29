-- CreateTable
CREATE TABLE "EnginePerson" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "retiredAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "nextHealthAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EnginePerson_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EngineConnection" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceRowId" TEXT NOT NULL,
    "accountHash" TEXT NOT NULL,
    "epoch" TEXT NOT NULL,
    "signedOut" BOOLEAN NOT NULL DEFAULT false,
    "retiredAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "nextFullListAt" TIMESTAMP(3) NOT NULL,
    "lastFullListAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EngineConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EngineOutbox" (
    "seq" SERIAL NOT NULL,
    "personId" TEXT NOT NULL,
    "connectionId" TEXT,
    "kind" TEXT NOT NULL,
    "body" JSONB,
    "batchId" TEXT,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "parkedCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EngineOutbox_pkey" PRIMARY KEY ("seq")
);

-- CreateIndex
CREATE INDEX "EnginePerson_userId_idx" ON "EnginePerson"("userId");

-- CreateIndex
CREATE INDEX "EngineConnection_personId_idx" ON "EngineConnection"("personId");

-- CreateIndex
CREATE INDEX "EngineConnection_source_sourceRowId_idx" ON "EngineConnection"("source", "sourceRowId");

-- CreateIndex
CREATE INDEX "EngineOutbox_connectionId_seq_idx" ON "EngineOutbox"("connectionId", "seq");

-- CreateIndex
CREATE INDEX "EngineOutbox_personId_idx" ON "EngineOutbox"("personId");

-- One active identity per user and per linked source.
CREATE UNIQUE INDEX "EnginePerson_active_userId_key" ON "EnginePerson"("userId") WHERE "retiredAt" IS NULL;

CREATE UNIQUE INDEX "EngineConnection_active_source_row_key" ON "EngineConnection"("source", "sourceRowId") WHERE "retiredAt" IS NULL;
