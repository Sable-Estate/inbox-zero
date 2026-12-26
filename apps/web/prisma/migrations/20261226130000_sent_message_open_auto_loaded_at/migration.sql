-- Empty means no machine load was seen. Old rows stay as they are.
ALTER TABLE "SentMessageOpen" ADD COLUMN "autoLoadedAt" TIMESTAMP(3);
-- Empty means the provider's answer was never recorded.
ALTER TABLE "SentMessageOpen" ADD COLUMN "sentAt" TIMESTAMP(3);
