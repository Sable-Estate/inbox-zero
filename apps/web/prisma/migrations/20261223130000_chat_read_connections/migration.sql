-- CreateEnum
CREATE TYPE "ChatReadProvider" AS ENUM ('SLACK', 'TEAMS');

-- CreateEnum
CREATE TYPE "ChatReadConversationKind" AS ENUM ('DM', 'GROUP_DM', 'CHANNEL');

-- CreateTable
CREATE TABLE "ChatReadConnection" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "provider" "ChatReadProvider" NOT NULL,
    "isConnected" BOOLEAN NOT NULL DEFAULT true,
    "workspaceId" TEXT NOT NULL,
    "workspaceName" TEXT,
    "providerUserId" TEXT,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "expiresAt" TIMESTAMP(3),
    "scopes" TEXT NOT NULL,
    "subscriptionId" TEXT,
    "subscriptionExpiresAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),
    "emailAccountId" TEXT NOT NULL,

    CONSTRAINT "ChatReadConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatReadConversation" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "providerConversationId" TEXT NOT NULL,
    "name" TEXT,
    "kind" "ChatReadConversationKind" NOT NULL,
    "participantIds" TEXT[],
    "lastMessageAt" TIMESTAMP(3),
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "isOpen" BOOLEAN NOT NULL DEFAULT false,
    "syncCursor" TEXT,
    "syncedAt" TIMESTAMP(3),
    "syncError" TEXT,
    "connectionId" TEXT NOT NULL,

    CONSTRAINT "ChatReadConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatReadMessage" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "providerMessageId" TEXT NOT NULL,
    "senderId" TEXT,
    "senderName" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "text" TEXT NOT NULL,
    "permalink" TEXT,
    "threadId" TEXT,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "connectionId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,

    CONSTRAINT "ChatReadMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ChatReadConnection_emailAccountId_idx" ON "ChatReadConnection"("emailAccountId");

-- CreateIndex
CREATE INDEX "ChatReadConnection_provider_workspaceId_idx" ON "ChatReadConnection"("provider", "workspaceId");

-- CreateIndex
CREATE INDEX "ChatReadConnection_isConnected_subscriptionExpiresAt_idx" ON "ChatReadConnection"("isConnected", "subscriptionExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ChatReadConnection_emailAccountId_provider_key" ON "ChatReadConnection"("emailAccountId", "provider");

-- CreateIndex
CREATE INDEX "ChatReadConversation_connectionId_lastMessageAt_idx" ON "ChatReadConversation"("connectionId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "ChatReadConversation_connectionId_kind_idx" ON "ChatReadConversation"("connectionId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "ChatReadConversation_connectionId_providerConversationId_key" ON "ChatReadConversation"("connectionId", "providerConversationId");

-- CreateIndex
CREATE INDEX "ChatReadMessage_conversationId_sentAt_idx" ON "ChatReadMessage"("conversationId", "sentAt");

-- CreateIndex
CREATE INDEX "ChatReadMessage_conversationId_isRead_idx" ON "ChatReadMessage"("conversationId", "isRead");

-- CreateIndex
CREATE INDEX "ChatReadMessage_connectionId_sentAt_idx" ON "ChatReadMessage"("connectionId", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "ChatReadMessage_connectionId_providerMessageId_key" ON "ChatReadMessage"("connectionId", "providerMessageId");

-- AddForeignKey
ALTER TABLE "ChatReadConnection" ADD CONSTRAINT "ChatReadConnection_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatReadConversation" ADD CONSTRAINT "ChatReadConversation_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "ChatReadConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatReadMessage" ADD CONSTRAINT "ChatReadMessage_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "ChatReadConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatReadMessage" ADD CONSTRAINT "ChatReadMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "ChatReadConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
