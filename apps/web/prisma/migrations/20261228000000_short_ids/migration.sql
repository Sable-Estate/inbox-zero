-- CreateEnum
CREATE TYPE "RefKind" AS ENUM ('output', 'rule');

-- CreateTable
CREATE TABLE "Ref" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT NOT NULL,
    "kind" "RefKind" NOT NULL,
    "targetId" TEXT NOT NULL,
    "shortId" TEXT,
    "alias" BOOLEAN NOT NULL DEFAULT false,
    "lastTryAt" TIMESTAMP(3) NOT NULL,
    "nextTryAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Ref_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Ref_userId_shortId_key" ON "Ref"("userId", "shortId");

-- CreateIndex
CREATE UNIQUE INDEX "Ref_user_kind_target_key" ON "Ref"("userId", "kind", "targetId") WHERE "alias" = false;

-- CreateIndex
CREATE INDEX "Ref_userId_kind_targetId_idx" ON "Ref"("userId", "kind", "targetId");

-- AddForeignKey
ALTER TABLE "Ref" ADD CONSTRAINT "Ref_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
