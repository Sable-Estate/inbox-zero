-- AlterTable
ALTER TABLE "ChatReadConnection" ADD COLUMN "leaseOwner" TEXT,
ADD COLUMN "leaseUntil" TIMESTAMP(3),
ADD COLUMN "lastSlackRunAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ChatReadConversation" ADD COLUMN "readFrom" TIMESTAMP(3),
ADD COLUMN "readUntil" TIMESTAMP(3);
