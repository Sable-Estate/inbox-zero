-- A person has at most one unfinished run by hand per workflow. Where several
-- are open already, the newest stays open and the others end.
UPDATE "WorkflowRun" AS r
SET "finishedAt" = now(),
    "state" = '{"phase":"done","counts":{"letters":0,"modelCalls":0,"answered":[]}}'::jsonb
WHERE r."byHand" = true
  AND r."finishedAt" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "WorkflowRun" AS newer
    WHERE newer."personId" = r."personId"
      AND newer."workflowId" = r."workflowId"
      AND newer."byHand" = true
      AND newer."finishedAt" IS NULL
      AND (newer."createdAt", newer."id") > (r."createdAt", r."id")
  );

CREATE UNIQUE INDEX "WorkflowRun_one_open_by_hand"
ON "WorkflowRun" ("personId", "workflowId")
WHERE "byHand" = true AND "finishedAt" IS NULL;
