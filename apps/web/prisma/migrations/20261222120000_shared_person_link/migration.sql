-- CreateTable
CREATE TABLE "SharedPersonLink" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "ravenPersonId" TEXT,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "matchedBy" TEXT NOT NULL,

    CONSTRAINT "SharedPersonLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SharedPersonLink_userId_key" ON "SharedPersonLink"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "SharedPersonLink_ravenPersonId_key" ON "SharedPersonLink"("ravenPersonId");

-- AddForeignKey
ALTER TABLE "SharedPersonLink" ADD CONSTRAINT "SharedPersonLink_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
