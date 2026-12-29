-- CreateTable
CREATE TABLE "WorkflowPass" (
    "personId" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "since" JSONB NOT NULL DEFAULT '{}',
    "leaseUntil" TIMESTAMP(3),

    CONSTRAINT "WorkflowPass_pkey" PRIMARY KEY ("personId")
);

-- CreateTable
CREATE TABLE "WorkflowRun" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "personId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "runKey" TEXT NOT NULL,
    "byHand" BOOLEAN NOT NULL DEFAULT false,
    "engineRunId" TEXT,
    "triggerItemIds" JSONB NOT NULL DEFAULT '[]',
    "state" JSONB NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL,
    "leaseUntil" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_personId_workflowId_runKey_key" ON "WorkflowRun"("personId", "workflowId", "runKey");

-- CreateIndex
CREATE INDEX "WorkflowRun_userId_idx" ON "WorkflowRun"("userId");

-- CreateIndex
CREATE INDEX "WorkflowRun_finishedAt_nextTryAt_idx" ON "WorkflowRun"("finishedAt", "nextTryAt");

-- CreateIndex
CREATE INDEX "WorkflowRun_engineRunId_idx" ON "WorkflowRun"("engineRunId");

-- AddForeignKey
ALTER TABLE "WorkflowRun" ADD CONSTRAINT "WorkflowRun_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
