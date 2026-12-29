ALTER TABLE "ExecutedRule" ADD COLUMN "fromOrganizationRule" BOOLEAN;

UPDATE "ExecutedRule" AS "executedRule"
SET "fromOrganizationRule" = "rule"."organizationRuleId" IS NOT NULL
FROM "Rule" AS "rule"
WHERE "executedRule"."ruleId" = "rule"."id";
