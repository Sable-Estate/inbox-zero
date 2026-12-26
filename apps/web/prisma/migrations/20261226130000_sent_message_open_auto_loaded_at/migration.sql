-- Empty means no machine load was seen. Old rows stay as they are.
ALTER TABLE "SentMessageOpen" ADD COLUMN "autoLoadedAt" TIMESTAMP(3);
