-- Empty now means "never chosen". A stored true is only the old default or cannot be told from it; a stored false was chosen.
ALTER TABLE "EmailAccount" ALTER COLUMN "sentMessageOpenTrackingEnabled" DROP DEFAULT;
ALTER TABLE "EmailAccount" ALTER COLUMN "sentMessageOpenTrackingEnabled" DROP NOT NULL;
UPDATE "EmailAccount" SET "sentMessageOpenTrackingEnabled" = NULL WHERE "sentMessageOpenTrackingEnabled" = true;
