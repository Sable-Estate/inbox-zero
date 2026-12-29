ALTER TABLE "User" ADD COLUMN "driveProvisioningAttemptedAt" TIMESTAMP(3);
CREATE INDEX "User_driveProvisioningAttemptedAt_idx" ON "User"("driveProvisioningAttemptedAt");
