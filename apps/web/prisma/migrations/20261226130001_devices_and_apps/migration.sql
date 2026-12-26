-- CreateEnum
CREATE TYPE "SignInLogEvent" AS ENUM ('SIGNED_IN', 'SIGNED_OUT', 'SIGNED_OUT_ELSEWHERE', 'APP_CONNECTED', 'APP_DISCONNECTED');

-- CreateEnum
CREATE TYPE "SignInLogMethod" AS ENUM ('GOOGLE', 'MICROSOFT', 'APPLE', 'COMPANY', 'EMAIL_CODE', 'PHONE_APP');

-- AlterTable
ALTER TABLE "MobilePushToken" ADD COLUMN     "sessionId" TEXT;

-- CreateTable
CREATE TABLE "SignInLog" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "event" "SignInLogEvent" NOT NULL,
    "method" "SignInLogMethod",
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "appName" TEXT,
    "sessionHash" TEXT,
    "userId" TEXT NOT NULL,

    CONSTRAINT "SignInLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SignInLog_userId_createdAt_idx" ON "SignInLog"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "SignInLog_sessionHash_idx" ON "SignInLog"("sessionHash");

-- CreateIndex
CREATE INDEX "MobilePushToken_sessionId_idx" ON "MobilePushToken"("sessionId");

-- AddForeignKey
ALTER TABLE "SignInLog" ADD CONSTRAINT "SignInLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MobilePushToken" ADD CONSTRAINT "MobilePushToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;
