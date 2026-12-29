-- CreateTable
CREATE TABLE "MailWork" (
    "emailAccountId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "threadId" TEXT,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL,
    "leaseUntil" TIMESTAMP(3),
    "givenUpAt" TIMESTAMP(3),
    "lastErrorName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MailWork_pkey" PRIMARY KEY ("emailAccountId","messageId")
);

-- CreateIndex
CREATE INDEX "MailWork_givenUpAt_nextTryAt_idx" ON "MailWork"("givenUpAt", "nextTryAt");

-- AddForeignKey
ALTER TABLE "MailWork" ADD CONSTRAINT "MailWork_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
