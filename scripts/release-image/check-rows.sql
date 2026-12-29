-- Run after the upgrade with -v ON_ERROR_STOP=1. Fails on the first wrong value.
DO $$
DECLARE
  problem text;
BEGIN
  IF (SELECT count(*) FROM "EmailAccount" WHERE id LIKE 'release1-%') <> 2 THEN
    RAISE EXCEPTION 'a mailbox is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM "EmailAccount" WHERE id LIKE 'release1-%' AND "startRulesAt" IS NULL) THEN
    RAISE EXCEPTION 'a mailbox has no startRulesAt';
  END IF;
  SELECT string_agg(id, ',') INTO problem FROM "EmailAccount"
  WHERE id LIKE 'release1-%'
    AND "sentMessageOpenTrackingChoice" IS DISTINCT FROM (CASE WHEN "sentMessageOpenTrackingEnabled" THEN NULL ELSE false END);
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION 'sentMessageOpenTrackingChoice is wrong for %', problem;
  END IF;
  IF (SELECT "fromOrganizationRule" FROM "ExecutedRule" WHERE id = 'release1-executed-org') IS DISTINCT FROM true
    OR (SELECT "fromOrganizationRule" FROM "ExecutedRule" WHERE id = 'release1-executed-own') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'fromOrganizationRule is wrong';
  END IF;
  IF (SELECT count(*) FROM "ChatMessage" WHERE "chatId" = 'release1-chat-1') <> 2 THEN
    RAISE EXCEPTION 'a chat message is missing';
  END IF;
  IF (SELECT count(*) FROM "ssoProvider" WHERE id LIKE 'release1-sso-%') <> 2 THEN
    RAISE EXCEPTION 'a company sign-in provider is missing';
  END IF;
END $$;
SELECT 'rows ok';
