-- CreateTable
CREATE TABLE "ImapConnection" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "emailAccountId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "password" TEXT,
    "imapHost" TEXT NOT NULL,
    "imapPort" INTEGER NOT NULL,
    "imapSecurity" TEXT NOT NULL,
    "smtpHost" TEXT NOT NULL,
    "smtpPort" INTEGER NOT NULL,
    "smtpSecurity" TEXT NOT NULL,
    "syncState" JSONB,
    "syncLeaseUntil" TIMESTAMP(3),
    "syncBackoffUntil" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),

    CONSTRAINT "ImapConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImapLabel" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "emailAccountId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" JSONB,

    CONSTRAINT "ImapLabel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImapMessageLabel" (
    "emailAccountId" TEXT NOT NULL,
    "messageKey" TEXT NOT NULL,
    "labelId" TEXT NOT NULL,

    CONSTRAINT "ImapMessageLabel_pkey" PRIMARY KEY ("emailAccountId","messageKey","labelId")
);

-- CreateTable
CREATE TABLE "ImapMessageIndex" (
    "id" TEXT NOT NULL,
    "emailAccountId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "folder" TEXT NOT NULL,
    "uidValidity" BIGINT NOT NULL,
    "uid" INTEGER NOT NULL,
    "objectId" TEXT,
    "headerMessageId" TEXT,
    "inReplyTo" TEXT,
    "referencesText" TEXT,
    "threadId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "fromText" TEXT NOT NULL,
    "toText" TEXT NOT NULL,
    "internalDate" TIMESTAMP(3) NOT NULL,
    "hasAttachment" BOOLEAN NOT NULL DEFAULT false,
    "rulesPending" BOOLEAN NOT NULL DEFAULT false,
    "rulesTries" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ImapMessageIndex_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ImapConnection_emailAccountId_key" ON "ImapConnection"("emailAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "ImapLabel_emailAccountId_name_key" ON "ImapLabel"("emailAccountId", "name");

-- CreateIndex
CREATE INDEX "ImapMessageLabel_labelId_idx" ON "ImapMessageLabel"("labelId");

-- CreateIndex
CREATE INDEX "ImapMessageIndex_emailAccountId_threadId_idx" ON "ImapMessageIndex"("emailAccountId", "threadId");

-- CreateIndex
CREATE INDEX "ImapMessageIndex_emailAccountId_headerMessageId_idx" ON "ImapMessageIndex"("emailAccountId", "headerMessageId");

-- CreateIndex
CREATE INDEX "ImapMessageIndex_emailAccountId_folder_internalDate_idx" ON "ImapMessageIndex"("emailAccountId", "folder", "internalDate");

-- CreateIndex
CREATE INDEX "ImapMessageIndex_emailAccountId_rulesPending_idx" ON "ImapMessageIndex"("emailAccountId", "rulesPending");

-- CreateIndex
CREATE UNIQUE INDEX "ImapMessageIndex_emailAccountId_messageId_key" ON "ImapMessageIndex"("emailAccountId", "messageId");

-- AddForeignKey
ALTER TABLE "ImapConnection" ADD CONSTRAINT "ImapConnection_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapLabel" ADD CONSTRAINT "ImapLabel_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapMessageLabel" ADD CONSTRAINT "ImapMessageLabel_labelId_fkey" FOREIGN KEY ("labelId") REFERENCES "ImapLabel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapMessageIndex" ADD CONSTRAINT "ImapMessageIndex_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
