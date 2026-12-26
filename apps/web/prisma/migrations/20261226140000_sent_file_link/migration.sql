-- CreateTable
CREATE TABLE "SentFileLink" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "shareId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "emailAccountId" TEXT NOT NULL,
    "sentMessageOpenId" TEXT,
    "leftConversationAt" TIMESTAMP(3),
    "firstOpenedAt" TIMESTAMP(3),
    "lastOpenedAt" TIMESTAMP(3),
    "openCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "SentFileLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SentFileLink_shareId_key" ON "SentFileLink"("shareId");

-- CreateIndex
CREATE INDEX "SentFileLink_sentMessageOpenId_idx" ON "SentFileLink"("sentMessageOpenId");

-- CreateIndex
CREATE INDEX "SentFileLink_emailAccountId_idx" ON "SentFileLink"("emailAccountId");

-- CreateIndex
CREATE INDEX "SentFileLink_userId_idx" ON "SentFileLink"("userId");

-- AddForeignKey
ALTER TABLE "SentFileLink" ADD CONSTRAINT "SentFileLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentFileLink" ADD CONSTRAINT "SentFileLink_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentFileLink" ADD CONSTRAINT "SentFileLink_sentMessageOpenId_fkey" FOREIGN KEY ("sentMessageOpenId") REFERENCES "SentMessageOpen"("id") ON DELETE SET NULL ON UPDATE CASCADE;
