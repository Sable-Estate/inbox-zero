-- AlterTable
ALTER TABLE "EmailAccount" ADD COLUMN     "mailCheckFrom" TIMESTAMP(3),
ADD COLUMN     "mailCheckNextTryAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "EmailAccount_mailCheckNextTryAt_idx" ON "EmailAccount"("mailCheckNextTryAt");
