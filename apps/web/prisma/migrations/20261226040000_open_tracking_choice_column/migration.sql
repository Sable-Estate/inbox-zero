-- Empty means "never chosen". A stored true in the old column is only the old default or cannot be told from it; a stored false was chosen.
ALTER TABLE "EmailAccount" ADD COLUMN "sentMessageOpenTrackingChoice" BOOLEAN;
UPDATE "EmailAccount" SET "sentMessageOpenTrackingChoice" = false WHERE "sentMessageOpenTrackingEnabled" = false;
