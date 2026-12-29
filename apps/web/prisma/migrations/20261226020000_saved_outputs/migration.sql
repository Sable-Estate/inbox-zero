-- CreateEnum
CREATE TYPE "SavedOutputSourceKind" AS ENUM ('EMAIL', 'CHAT', 'FILE');

-- CreateTable
CREATE TABLE "SavedOutput" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "appName" TEXT,
    "requestKey" TEXT NOT NULL,
    "madeAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedOutput_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SavedOutputSource" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "order" INTEGER NOT NULL,
    "kind" "SavedOutputSourceKind" NOT NULL,
    "emailAccountId" TEXT,
    "messageId" TEXT,
    "threadId" TEXT,
    "conversationId" TEXT,
    "fileId" TEXT,
    "title" TEXT,
    "link" TEXT,
    "savedOutputId" TEXT NOT NULL,

    CONSTRAINT "SavedOutputSource_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SavedOutput_userId_deletedAt_madeAt_idx" ON "SavedOutput"("userId", "deletedAt", "madeAt");

-- CreateIndex
CREATE UNIQUE INDEX "SavedOutput_userId_requestKey_key" ON "SavedOutput"("userId", "requestKey");

-- CreateIndex
CREATE INDEX "SavedOutputSource_savedOutputId_order_idx" ON "SavedOutputSource"("savedOutputId", "order");

-- CreateIndex
CREATE INDEX "SavedOutputSource_emailAccountId_idx" ON "SavedOutputSource"("emailAccountId");

-- AddForeignKey
ALTER TABLE "SavedOutput" ADD CONSTRAINT "SavedOutput_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedOutputSource" ADD CONSTRAINT "SavedOutputSource_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedOutputSource" ADD CONSTRAINT "SavedOutputSource_savedOutputId_fkey" FOREIGN KEY ("savedOutputId") REFERENCES "SavedOutput"("id") ON DELETE CASCADE ON UPDATE CASCADE;
