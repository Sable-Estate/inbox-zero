-- Made-up rows for the schema of the live branch, used to see that a release
-- upgrade keeps data. Nothing here is real.
INSERT INTO "User" (id, "updatedAt", email) VALUES
  ('release1-user-1', now(), 'user-one@example.test'),
  ('release1-user-2', now(), 'user-two@example.test');

INSERT INTO "Account" (id, "updatedAt", "userId", provider, "providerAccountId") VALUES
  ('release1-account-1', now(), 'release1-user-1', 'google', 'provider-account-1'),
  ('release1-account-2', now(), 'release1-user-2', 'google', 'provider-account-2');

-- The second mailbox had open tracking switched off.
INSERT INTO "EmailAccount" (id, "updatedAt", email, "userId", "accountId", "sentMessageOpenTrackingEnabled") VALUES
  ('release1-mailbox-1', now(), 'mailbox-one@example.test', 'release1-user-1', 'release1-account-1', true),
  ('release1-mailbox-2', now(), 'mailbox-two@example.test', 'release1-user-2', 'release1-account-2', false);

INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES
  ('release1-org-1', 'Example Org', 'example-org', now());
INSERT INTO "OrganizationRule" (id, "updatedAt", "organizationId", name) VALUES
  ('release1-org-rule-1', now(), 'release1-org-1', 'Organization rule');

INSERT INTO "Rule" (id, "updatedAt", name, "emailAccountId", "organizationRuleId") VALUES
  ('release1-rule-org', now(), 'Rule from the organization', 'release1-mailbox-1', 'release1-org-rule-1'),
  ('release1-rule-own', now(), 'Own rule', 'release1-mailbox-2', NULL);

INSERT INTO "ExecutedRule" (id, "updatedAt", "threadId", "messageId", automated, status, "emailAccountId", "ruleId") VALUES
  ('release1-executed-org', now(), 'thread-1', 'message-1', true, 'APPLIED', 'release1-mailbox-1', 'release1-rule-org'),
  ('release1-executed-own', now(), 'thread-2', 'message-2', true, 'APPLIED', 'release1-mailbox-2', 'release1-rule-own');

INSERT INTO "Chat" (id, "updatedAt", "emailAccountId") VALUES
  ('release1-chat-1', now(), 'release1-mailbox-1');
INSERT INTO "ChatMessage" (id, "updatedAt", role, "chatId", parts) VALUES
  ('release1-chat-message-1', now(), 'user', 'release1-chat-1', '[{"type":"text","text":"Hello"}]'),
  ('release1-chat-message-2', now(), 'assistant', 'release1-chat-1', '[{"type":"text","text":"Hi"}]');

INSERT INTO "ssoProvider" (id, issuer, "providerId", domain) VALUES
  ('release1-sso-1', 'https://sso-one.example.test', 'provider-one', 'one.example.test'),
  ('release1-sso-2', 'https://sso-two.example.test', 'provider-two', 'two.example.test');
