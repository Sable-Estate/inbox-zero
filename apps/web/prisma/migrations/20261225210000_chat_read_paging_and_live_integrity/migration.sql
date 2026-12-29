-- AlterTable
ALTER TABLE "ChatReadConversation" ADD COLUMN     "webUrl" TEXT,
ADD COLUMN     "pendingFetch" BOOLEAN NOT NULL DEFAULT false;
