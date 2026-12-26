-- AlterTable
ALTER TABLE "EmailAccount" ADD COLUMN "startRulesAt" TIMESTAMP(3);

-- Mailboxes that exist today keep their rules exactly as they are.
UPDATE "EmailAccount" SET "startRulesAt" = CURRENT_TIMESTAMP;
