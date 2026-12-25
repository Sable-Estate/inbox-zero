DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "ssoProvider"
    GROUP BY lower(btrim(domain))
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot add unique company sign-in domains: duplicate normalized domains exist. Resolve them and rerun this migration.';
  END IF;
END $$;

DROP INDEX IF EXISTS "ssoProvider_domain_idx";

CREATE UNIQUE INDEX "ssoProvider_domain_lower_key"
ON "ssoProvider" (lower(btrim(domain)));
