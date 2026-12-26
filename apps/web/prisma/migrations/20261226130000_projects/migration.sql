-- CreateTable
CREATE TABLE "ProjectItem" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "personId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'waiting',
    "shareId" TEXT,
    "title" TEXT,
    "threadId" TEXT,
    "mime" TEXT,
    "size" BIGINT,
    "sentAt" TIMESTAMP(3),
    "failReason" TEXT,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "hiddenAt" TIMESTAMP(3),
    "removeAt" TIMESTAMP(3),
    "removedBy" TEXT,
    "standingSince" TIMESTAMP(3),

    CONSTRAINT "ProjectItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProjectCopy" (
    "shareId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "complete" BOOLEAN NOT NULL DEFAULT false,
    "kind" TEXT NOT NULL,
    "meta" JSONB NOT NULL,
    "html" TEXT,
    "text" TEXT,

    CONSTRAINT "ProjectCopy_pkey" PRIMARY KEY ("shareId")
);

-- CreateTable
CREATE TABLE "ProjectCopyPart" (
    "shareId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "mime" TEXT,
    "data" BYTEA NOT NULL,

    CONSTRAINT "ProjectCopyPart_pkey" PRIMARY KEY ("shareId","kind","name","seq")
);

-- CreateTable
CREATE TABLE "ProjectHidden" (
    "projectId" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "hiddenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removeAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectHidden_pkey" PRIMARY KEY ("projectId")
);

-- CreateIndex
CREATE INDEX "ProjectItem_projectId_idx" ON "ProjectItem"("projectId");
CREATE INDEX "ProjectItem_state_nextTryAt_idx" ON "ProjectItem"("state", "nextTryAt");
CREATE INDEX "ProjectItem_shareId_idx" ON "ProjectItem"("shareId");
CREATE UNIQUE INDEX "ProjectItem_active_key" ON "ProjectItem"("personId", "projectId", "connectionId", "itemId") WHERE "hiddenAt" IS NULL;

-- AddForeignKey
ALTER TABLE "ProjectCopyPart" ADD CONSTRAINT "ProjectCopyPart_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "ProjectCopy"("shareId") ON DELETE CASCADE ON UPDATE CASCADE;
