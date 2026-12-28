-- The same company sign-in domain twice, one in capitals. The unique index
-- of the release refuses a database that holds this.
INSERT INTO "ssoProvider" (id, issuer, "providerId", domain) VALUES
  ('release1-sso-a', 'https://sso-a.example.test', 'provider-a', 'same.example.test'),
  ('release1-sso-b', 'https://sso-b.example.test', 'provider-b', 'SAME.example.test');
